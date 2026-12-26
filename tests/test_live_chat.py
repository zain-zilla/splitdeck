from __future__ import annotations

import pytest
from unittest.mock import patch

import json
import threading
import time
from pathlib import Path
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner


class ControlledAdapter:
    """Fake adapter with controllable delays, gates (threading.Event), and optional errors."""

    def __init__(
        self,
        name: str,
        *,
        delay_sec: float = 0.0,
        gate: threading.Event | None = None,
        started: threading.Event | None = None,
        on_done: threading.Event | None = None,
        fail: bool = False,
    ) -> None:
        self.name = name
        self.delay_sec = delay_sec
        self.gate = gate
        self.fail_on_timeout = False
        self.started = started
        self.on_done = on_done
        self.fail = fail
        self.is_fake = False

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        if self.started:
            self.started.set()
        if self.gate:
            if not self.gate.wait(timeout=5) and self.fail_on_timeout:
                raise TimeoutError("Reply gate timed out")
        if self.delay_sec > 0:
            time.sleep(self.delay_sec)
        if self.on_done and role == "chat":
            self.on_done.set()
        if self.fail:
            raise RuntimeError(f"{self.name} boom")
        if role == "speaker_summary":
            return AdapterResult(
                ok=True,
                text="What each said: all replied.\nDisagreements: none.\nDecided: nothing decided yet.\nNext: pick one.",
                model=model or self.name,
            )
        if role == "plan":
            return AdapterResult(ok=True, text="Plan ready.", model=model or self.name)
        if role == "review_plan":
            return AdapterResult(ok=True, text="Plan ok\nSCORE: 8/10\nREADY TO APPROVE", model=model or self.name)
        if role == "build":
            Path(work_dir).mkdir(parents=True, exist_ok=True)
            (Path(work_dir) / "index.html").write_text("<h1>Hi</h1>", encoding="utf-8")
            return AdapterResult(ok=True, text="Built.", model=model or self.name)
        if role == "review_build":
            return AdapterResult(ok=True, text="REASONS: none\nSCORE: 9/10\nSAFE TO MERGE", model=model or self.name)
        return AdapterResult(ok=True, text=f"{self.name.upper()} reply ok", model=model or self.name)


def test_live_chat_stream_emits_user_thinking_arrival_order_and_speaker(tmp_path: Path):
    allow_gemini = threading.Event()
    allow_claude = threading.Event()
    adapters = {
        "gpt": ControlledAdapter("gpt"),
        "gemini": ControlledAdapter("gemini", gate=allow_gemini),
        "claude": ControlledAdapter("claude", gate=allow_claude),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    for adapter in adapters.values():
        adapter.fail_on_timeout = True
    app = create_app(db=Database(tmp_path / "stream.db"), runner=runner, gpt_mode="codex")
    released = []

    async def gated_app(scope, receive, send):
        # TestClient can buffer the entire response. Advance at the ASGI send
        # boundary, once the preceding NDJSON reply has actually been sent.
        async def forward(message):
            await send(message)
            if message["type"] != "http.response.body" or not message.get("body"):
                return
            for line in message["body"].splitlines():
                event = json.loads(line)
                if event.get("type") == "agent_reply":
                    agent = event["agent"]
                    if agent in gates:
                        released.append(agent)
                        gates[agent].set()

        await app(scope, receive, forward if scope["path"].endswith("/chat/stream") else send)

    gates = {"gpt": allow_gemini, "gemini": allow_claude}
    client = TestClient(gated_app)

    pid = client.post("/api/projects", json={"name": "Live Chat", "folder": str(tmp_path / "p1"), "brief": "Brief"}).json()["id"]

    events = []
    with client.stream("POST", f"/api/projects/{pid}/chat/stream", json={"text": "Hello team", "target": "all"}) as resp:
        assert resp.status_code == 200
        for line in resp.iter_lines():
            if line.strip():
                ev = json.loads(line)
                events.append(ev)
    assert released == ["gpt", "gemini"]
    assert all(e.get("ok") for e in events if e["type"] == "agent_reply")
    types = [e["type"] for e in events]
    assert types[0] == "user_message"
    assert events[0]["message"]["content"] == "Hello team"
    assert types[1] == "thinking"
    assert events[1]["agents"] == ["claude", "gemini", "gpt"]

    # Answers MUST arrive in deterministic order: gpt -> gemini -> claude!
    reply_agents = [e["agent"] for e in events if e["type"] == "agent_reply"]
    assert reply_agents == ["gpt", "gemini", "claude"]

    # Then speaker thinking -> speaker summary -> done
    assert "thinking_speaker" in types
    assert "speaker_summary" in types
    assert types[-1] == "done"
    assert types.index("speaker_summary") > max(i for i, t in enumerate(types) if t == "agent_reply")


def test_project_lock_blocks_chat_plan_approve_fix_and_releases_on_error_and_restart(tmp_path: Path):
    started = threading.Event()
    release = threading.Event()

    adapters = {
        "claude": ControlledAdapter("claude", gate=release, started=started),
        "gemini": ControlledAdapter("gemini"),
        "gpt": ControlledAdapter("gpt"),
    }
    db_path = tmp_path / "lock.db"
    db = Database(db_path)
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex"))

    pid1 = client.post("/api/projects", json={"name": "Locked Proj", "folder": str(tmp_path / "l1"), "brief": "B1"}).json()["id"]
    pid2 = client.post("/api/projects", json={"name": "Other Proj", "folder": str(tmp_path / "l2"), "brief": "B2"}).json()["id"]

    # Start a Plan round on project 1 in background thread (blocks on `release`)
    t = threading.Thread(target=lambda: client.post(f"/api/projects/{pid1}/plan"), daemon=True)
    t.start()
    assert started.wait(timeout=3), "Plan round did not start"

    # While Plan is running on project 1: Chat, Chat Stream, Plan, Approve, Fix MUST ALL be blocked with 409 + clear reason!
    for method, url, payload in (
        ("POST", f"/api/projects/{pid1}/chat", {"text": "Ping"}),
        ("POST", f"/api/projects/{pid1}/chat/stream", {"text": "Ping stream"}),
        ("POST", f"/api/projects/{pid1}/plan", None),
        ("POST", f"/api/projects/{pid1}/approve/999?decision=approved", None),
        ("POST", f"/api/projects/{pid1}/fix", None),
    ):
        r = client.request(method, url, json=payload) if payload is not None else client.request(method, url)
        assert r.status_code == 409, f"{url} returned {r.status_code}"
        detail = r.json().get("detail", "").lower()
        assert "running" in detail or "busy" in detail

    # Project 2 is NOT locked while project 1 is busy
    r_p2 = client.post(f"/api/projects/{pid2}/chat", json={"text": "@note quick note"})
    assert r_p2.status_code == 200

    # Release project 1 -> lock MUST clear
    release.set()
    t.join(timeout=5)
    r_after = client.post(f"/api/projects/{pid1}/chat", json={"text": "@note unlocked now"})
    assert r_after.status_code == 200

    # Lock MUST also release if a runner raises an error
    fail_adapters = {
        "claude": ControlledAdapter("claude", fail=True),
        "gemini": ControlledAdapter("gemini", fail=True),
        "gpt": ControlledAdapter("gpt", fail=True),
    }
    fail_client = TestClient(
        create_app(db=Database(tmp_path / "fail_lock.db"), runner=CliAgentRunner(registry=AdapterRegistry(adapters=fail_adapters, gpt_mode="codex")), gpt_mode="codex")
    )
    fpid = fail_client.post("/api/projects", json={"name": "Fail Proj", "folder": str(tmp_path / "fl"), "brief": "B"}).json()["id"]
    fail_client.post(f"/api/projects/{fpid}/plan")
    # Next call must NOT be stuck locked (must return 200, not 409)
    r_next = fail_client.post(f"/api/projects/{fpid}/chat", json={"text": "@note not stuck"})
    assert r_next.status_code == 200

    # After a simulated server restart (new create_app on same DB), no project stays locked!
    restarted = TestClient(create_app(db=Database(db_path), runner=runner, gpt_mode="codex"))
    r_restart = restarted.post(f"/api/projects/{pid1}/chat", json={"text": "@note after restart"})
    assert r_restart.status_code == 200


def test_closing_window_mid_round_lets_round_finish_saves_answers_and_unlocks(tmp_path: Path):
    release = threading.Event()
    started = threading.Event()

    adapters = {
        "claude": ControlledAdapter("claude", gate=release, started=started),
        "gemini": ControlledAdapter("gemini", gate=release),
        "gpt": ControlledAdapter("gpt", gate=release),
    }
    db = Database(tmp_path / "detach.db")
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex"))

    pid = client.post("/api/projects", json={"name": "Detach Proj", "folder": str(tmp_path / "det"), "brief": "Brief"}).json()["id"]

    # Client opens stream, reads ONLY the first event (user_message), then closes the window immediately!
    got_first = False
    with client.stream("POST", f"/api/projects/{pid}/chat/stream", json={"text": "Answer while I close tab", "target": "all"}) as resp:
        assert resp.status_code == 200
        for line in resp.iter_lines():
            if line.strip():
                ev = json.loads(line)
                if ev["type"] == "user_message":
                    got_first = True
                    break  # Simulate closing the browser window right after sending!

    assert got_first is True
    assert started.wait(timeout=3)

    # Now let the background round complete AFTER the HTTP connection closed
    release.set()

    # Wait briefly for background worker to save all answers + speaker summary and unlock
    deadline = time.time() + 5.0
    st = None
    while time.time() < deadline:
        st = client.get(f"/api/projects/{pid}").json()
        has_speaker = any(m["kind"] == "speaker_summary" for m in st["messages"])
        if has_speaker and not st.get("active_round"):
            break
        time.sleep(0.05)

    assert st is not None
    senders = {m["sender"] for m in st["messages"] if m["kind"] == "chat"}
    assert {"zilla", "claude", "gemini", "gpt"}.issubset(senders)
    assert any(m["kind"] == "speaker_summary" for m in st["messages"])
    assert not st.get("active_round")

    # And project is unlocked for the next message when Zilla comes back!
    r_back = client.post(f"/api/projects/{pid}/chat", json={"text": "@note I am back"})
    assert r_back.status_code == 200


@pytest.fixture
def round_client(tmp_path):
    db = Database(tmp_path / "round.db")
    adapters = {name: ControlledAdapter(name) for name in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=db, runner=runner), raise_server_exceptions=False)
    created = client.post("/api/projects", json={
        "name": "Test", "folder": str(tmp_path / "project"), "brief": "Test",
    }).json()
    return client, db, created


@pytest.mark.parametrize("action", ["chat", "chat/stream", "plan", "approve", "fix"])
def test_final_state_is_unlocked(round_client, action):
    client, db, project = round_client
    base = f"/api/projects/{project['id']}"
    if action == "approve":
        state = client.post(base + "/plan").json()["state"]
        action += "/" + str(state["approvals"][0]["id"])
    response = client.post(base + "/" + action, json={"text": "@claude hi"})
    result = json.loads(response.text.splitlines()[-1])
    if action == "chat/stream":
        assert result["type"] == "done"
    assert result["state"]["active_round"] is None
    assert client.post(base + "/chat", json={"text": "@note next"}).status_code == 200


@pytest.mark.parametrize("failure", ["save", "start"])
def test_stream_setup_failure_unlocks(round_client, failure):
    client, db, project = round_client
    base = f"/api/projects/{project['id']}"
    original = threading.Thread.start

    def fail_worker(thread):
        if getattr(thread._target, "__name__", "") == "worker":
            raise RuntimeError("worker unavailable")
        return original(thread)

    fault = (patch.object(db, "add_message", side_effect=RuntimeError("save failed"))
             if failure == "save" else patch.object(threading.Thread, "start", fail_worker))
    with fault:
        assert client.post(base + "/chat/stream", json={"text": "hi"}).status_code == 500
    assert client.get(base).json()["active_round"] is None


def test_baseline_stays_server_side(round_client):
    client, db, project = round_client
    db.update_project(project["id"], baseline_manifest={"private-file": "digest"})
    base = f"/api/projects/{project['id']}"
    for response in [json.dumps(project), client.get("/api/projects").text, client.get(base).text,
                     client.post(base + "/chat/stream", json={"text": "@note hello"}).text]:
        assert "baseline_manifest" not in response
        assert "private-file" not in response
    assert db.get_project(project["id"])["baseline_manifest"] == {"private-file": "digest"}


@pytest.mark.parametrize("limited", ["claude", "gemini", "gpt"])
def test_known_limit_skips_only_exhausted_agent(tmp_path, limited):
    from app.usage import format_quota_window

    reset = time.time() + 1800
    db = Database(tmp_path / "limit.db")
    pid = db.create_project("Limit", str(tmp_path), [], "Chat")["id"]
    db.save_provider_limit("claude", {"rate_limit_info": {"unifiedWindows": {
        "five_hour": {"utilization": 1 if limited == "claude" else 0, "resetsAt": reset}}}})

    class Quota:
        def limits(self, name):
            return {"windows": [format_quota_window("5-hour", 0 if name == limited else 90, reset)]}

        def get_gpt_limits(self):
            return self.limits("gpt")

        def get_gemini_limits(self):
            return self.limits("gemini")

    adapters = {a: ControlledAdapter(a, started=threading.Event()) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex", usage_provider=Quota()))
    client.get("/api/usage").raise_for_status()
    data = client.post(f"/api/projects/{pid}/chat", json={"target":"all","text":"Hello"}).json()
    assert data["failed_agents"] == [limited]
    assert all(a.started.is_set() == (name != limited) for name, a in adapters.items())
    assert any("is out of usage. Back at" in m["content"] for m in data["state"]["messages"])
