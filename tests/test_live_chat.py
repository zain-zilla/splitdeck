from __future__ import annotations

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
        fail: bool = False,
    ) -> None:
        self.name = name
        self.delay_sec = delay_sec
        self.gate = gate
        self.started = started
        self.fail = fail
        self.is_fake = False

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        if self.started:
            self.started.set()
        if self.gate:
            self.gate.wait(timeout=5)
        if self.delay_sec > 0:
            time.sleep(self.delay_sec)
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
    # GPT finishes fastest (0.01s), Gemini second (0.08s), Claude last (0.16s).
    adapters = {
        "claude": ControlledAdapter("claude", delay_sec=0.16),
        "gemini": ControlledAdapter("gemini", delay_sec=0.08),
        "gpt": ControlledAdapter("gpt", delay_sec=0.01),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=Database(tmp_path / "stream.db"), runner=runner, gpt_mode="codex"))

    pid = client.post("/api/projects", json={"name": "Live Chat", "folder": str(tmp_path / "p1"), "brief": "Brief"}).json()["id"]

    events = []
    with client.stream("POST", f"/api/projects/{pid}/chat/stream", json={"text": "Hello team"}) as resp:
        assert resp.status_code == 200
        for line in resp.iter_lines():
            if line.strip():
                events.append(json.loads(line))

    types = [e["type"] for e in events]
    assert types[0] == "user_message"
    assert events[0]["message"]["content"] == "Hello team"
    assert types[1] == "thinking"
    assert events[1]["agents"] == ["claude", "gemini", "gpt"]

    # Answers MUST arrive as soon as each finishes: gpt -> gemini -> claude!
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
    with client.stream("POST", f"/api/projects/{pid}/chat/stream", json={"text": "Answer while I close tab"}) as resp:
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
