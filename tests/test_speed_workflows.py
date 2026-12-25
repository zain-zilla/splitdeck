from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult
from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner


class RecordingWorker:
    """Fake persistent chat worker that records every prompt and streams chunks."""

    def __init__(
        self,
        agent: str,
        model: str,
        *,
        chunks: list[str] | None = None,
        started: threading.Event | None = None,
        release: threading.Event | None = None,
    ) -> None:
        self.agent = agent
        self.model = model
        self.alive = True
        self.closed = False
        self.prompts: list[str] = []
        self.chunks = chunks or [f"{agent} ", "heard ", "you."]
        self.started = started
        self.release = release

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def start(self) -> None:
        self.alive = True

    def send_turn(self, prompt: str, *, on_delta=None, cancel_event: threading.Event | None = None) -> ChatTurnResult:
        self.prompts.append(prompt)
        if self.started:
            self.started.set()
        t0 = time.perf_counter()
        out = []
        first_ms = None
        for idx, ch in enumerate(self.chunks):
            if idx == 1 and self.release is not None:
                while not self.release.is_set():
                    if cancel_event and cancel_event.is_set():
                        self.alive = False
                        return ChatTurnResult(ok=False, text="", model=self.model, stopped=True, total_ms=int((time.perf_counter() - t0) * 1000))
                    time.sleep(0.01)
            if cancel_event and cancel_event.is_set():
                self.alive = False
                return ChatTurnResult(ok=False, text="", model=self.model, stopped=True, total_ms=int((time.perf_counter() - t0) * 1000))
            if first_ms is None:
                first_ms = max(1, int((time.perf_counter() - t0) * 1000))
            out.append(ch)
            if on_delta:
                on_delta(ch)
        if "mango" in prompt.lower() and "what is my word" in prompt.lower():
            reply = f"{self.agent.upper()} remembers: mango"
        elif "mango" in prompt.lower():
            reply = f"{self.agent.upper()} noted your word mango."
        else:
            reply = "".join(out)
        return ChatTurnResult(
            ok=True,
            text=reply,
            model=self.model,
            usage={"input_tokens": 40, "cache_read_tokens": 10, "output_tokens": 12},
            first_word_ms=first_ms,
            total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
        )

    def cancel_active(self) -> None:
        self.alive = False

    def close(self) -> None:
        self.closed = True
        self.alive = False


class RecordingOneShotAdapter:
    def __init__(self, name: str) -> None:
        self.name = name
        self.is_fake = False
        self.calls: list[dict] = []

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        self.calls.append({"role": role, "mode": mode, "model": model, "prompt": prompt})
        if role == "plan":
            return AdapterResult(ok=True, text="Plan using context.", model=model or self.name)
        if role == "review_plan":
            return AdapterResult(ok=True, text="Plan ok\nSCORE: 8/10\nREADY TO APPROVE", model=model or self.name)
        if role == "speaker_summary":
            return AdapterResult(
                ok=True,
                text=f"{self.name.upper()} summary:\nDecided: nothing decided yet.",
                model=model or self.name,
            )
        return AdapterResult(ok=True, text=f"{self.name.upper()} one-shot reply", model=model or self.name)


def test_mango_memory_after_kill_for_all_three_and_from_chat_to_plan(tmp_path: Path):
    workers: list[RecordingWorker] = []

    def factory(agent: str, model: str, system_prompt: str):
        w = RecordingWorker(agent, model)
        workers.append(w)
        return w

    oneshot = {a: RecordingOneShotAdapter(a) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=oneshot, gpt_mode="codex"))
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=factory)
    db = Database(tmp_path / "mango.db")
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex", chat_pool=pool))

    for agent in ("claude", "gemini", "gpt"):
        pdir = tmp_path / f"p_{agent}"
        pid = client.post("/api/projects", json={"name": f"Mango {agent}", "folder": str(pdir), "brief": "Memory test"}).json()["id"]

        # 1. Tell the AI "my word is mango" in Quick chat
        r1 = client.post(f"/api/projects/{pid}/chat", json={"text": "my word is mango", "target": agent})
        assert r1.status_code == 200

        # 2. Kill the open chat worker!
        live_for_agent = [w for w in workers if w.agent == agent and not w.closed]
        assert live_for_agent
        live_for_agent[-1].alive = False

        # 3. Ask for the word -> pool MUST restart AND send recap containing "my word is mango" + AI's own prior answer!
        r2 = client.post(f"/api/projects/{pid}/chat", json={"text": "What is my word?", "target": agent})
        assert r2.status_code == 200
        restarted = [w for w in workers if w.agent == agent][-1]
        assert "my word is mango" in restarted.prompts[-1].lower()
        assert f"{agent.upper()} noted your word mango." in restarted.prompts[-1]

        # 4. Chat-to-Plan (run once on claude project): Plan uses one-shot work path (separate cursor!) and MUST see "my word is mango"!
        if agent == "claude":
            r_plan = client.post(f"/api/projects/{pid}/plan")
            assert r_plan.status_code == 200
            plan_calls = [c for c in oneshot["claude"].calls if c["role"] == "plan"]
            assert len(plan_calls) == 1
            assert "my word is mango" in plan_calls[0]["prompt"].lower()

    pool.close_all()


def test_quick_mode_default_remembers_target_use_tools_and_speaker_rules(tmp_path: Path):
    workers: list[RecordingWorker] = []
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=lambda a, m, s: (w := RecordingWorker(a, m), workers.append(w))[0])
    oneshot = {a: RecordingOneShotAdapter(a) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=oneshot, gpt_mode="codex"))
    db = Database(tmp_path / "quick.db")
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex", chat_pool=pool))

    pid = client.post("/api/projects", json={"name": "Quick", "folder": str(tmp_path / "q"), "brief": "B"}).json()["id"]

    # 1. Default target with no @name and no explicit target -> Quick mode starts with GPT (NO speaker!)
    r1 = client.post(f"/api/projects/{pid}/chat", json={"text": "Quick hello"})
    assert r1.status_code == 200
    b1 = r1.json()
    assert b1["target"] == "gpt"
    assert not any(m["kind"] == "speaker_summary" for m in b1["state"]["messages"])

    # 2. Switch to @claude -> remembered per project! Next message with no target goes to claude!
    r2 = client.post(f"/api/projects/{pid}/chat", json={"text": "Ask claude", "target": "claude"})
    assert r2.json()["target"] == "claude"
    assert r2.json()["state"]["project"]["last_chat_target"] == "claude"

    r3 = client.post(f"/api/projects/{pid}/chat", json={"text": "Follow up without target"})
    assert r3.json()["target"] == "claude"

    # 3. use_tools=True bypasses the open no-tools pool and uses one-shot read-only adapter!
    before_os = len(oneshot["claude"].calls)
    r4 = client.post(f"/api/projects/{pid}/chat", json={"text": "Check files", "target": "claude", "use_tools": True})
    assert r4.status_code == 200
    assert len(oneshot["claude"].calls) == before_os + 1

    # 4. Turn auto_summary OFF -> @all does NOT auto-run speaker; manual Summarise button DOES!
    client.patch(f"/api/projects/{pid}/settings", json={"auto_summary": False})
    r5 = client.post(f"/api/projects/{pid}/chat", json={"text": "All thoughts", "target": "all"})
    assert r5.status_code == 200
    assert not any(m["kind"] == "speaker_summary" for m in r5.json()["state"]["messages"])

    r_sum = client.post(f"/api/projects/{pid}/summarise")
    assert r_sum.status_code == 200
    assert any(m["kind"] == "speaker_summary" for m in r_sum.json()["state"]["messages"])

    # 5. If Claude's limit is out (0% left on active window), Speaker falls back to Gemini and says so!
    future = int(time.time() + 3600)
    db.save_provider_limit(
        "claude",
        {
            "written_at": "2026-12-25T14:00:00Z",
            "rate_limit_info": {
                "unifiedWindows": {
                    "five_hour": {"utilization": 1.0, "resetsAt": future},
                    "seven_day": {"utilization": 0.4, "resetsAt": future + 86400},
                }
            },
        },
    )
    r_sum2 = client.post(f"/api/projects/{pid}/summarise")
    assert r_sum2.status_code == 200
    summaries = [m for m in r_sum2.json()["state"]["messages"] if m["kind"] == "speaker_summary"]
    assert summaries[-1]["sender"] == "gemini"
    assert "claude's limit is out" in summaries[-1]["content"].lower()
    pool.close_all()


def test_stream_deltas_timings_stop_button_and_health_code_version(tmp_path: Path):
    started = threading.Event()
    release = threading.Event()

    def factory(agent: str, model: str, system_prompt: str):
        return RecordingWorker(agent, model, chunks=["Part1 ", "Part2 ", "Part3"], started=started, release=release)

    oneshot = {a: RecordingOneShotAdapter(a) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=oneshot, gpt_mode="codex"))
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=factory)
    db = Database(tmp_path / "stop.db")
    app = create_app(db=db, runner=runner, gpt_mode="codex", chat_pool=pool)
    client = TestClient(app)

    # /api/health has startup-once code_version, pid, and busy flag
    h1 = client.get("/api/health").json()
    assert h1["code_version"] and len(h1["code_version"]) >= 8
    assert isinstance(h1["pid"], int) and h1["pid"] > 0
    assert h1["busy"] is False

    pid = client.post("/api/projects", json={"name": "Stream Stop", "folder": str(tmp_path / "ss"), "brief": "B"}).json()["id"]

    # 1. Start slow streaming chat -> while blocked mid-stream, /api/health.busy is True -> press Stop!
    stream_events = []

    def consume():
        with client.stream("POST", f"/api/projects/{pid}/chat/stream", json={"text": "Tell me a story", "target": "gpt"}) as resp:
            for line in resp.iter_lines():
                if line.strip():
                    stream_events.append(json.loads(line))

    t = threading.Thread(target=consume, daemon=True)
    t.start()
    assert started.wait(timeout=3)

    h_busy = client.get("/api/health").json()
    assert h_busy["busy"] is True
    assert h_busy["code_version"] == h1["code_version"]

    # Hit Stop!
    r_stop = client.post(f"/api/projects/{pid}/stop")
    assert r_stop.status_code == 200
    t.join(timeout=5)

    # Stopped answer MUST NOT be saved as a finished answer in SQLite, and project MUST be unlocked!
    st = client.get(f"/api/projects/{pid}").json()
    assert st["active_round"] is None
    gpt_saved = [m for m in st["messages"] if m["sender"] == "gpt"]
    assert len(gpt_saved) == 0
    assert any(e["type"] == "agent_stopped" for e in stream_events)

    # 2. Normal unblocked streaming round -> emits agent_delta chunks + saves final answer ONCE with timings!
    release.set()
    stream_events2 = []
    with client.stream("POST", f"/api/projects/{pid}/chat/stream", json={"text": "Stream cleanly", "target": "gpt"}) as resp:
        assert resp.status_code == 200
        for line in resp.iter_lines():
            if line.strip():
                stream_events2.append(json.loads(line))

    deltas = [e["delta"] for e in stream_events2 if e["type"] == "agent_delta"]
    assert deltas == ["Part1 ", "Part2 ", "Part3"]
    final_replies = [e for e in stream_events2 if e["type"] == "agent_reply"]
    assert len(final_replies) == 1
    msg = final_replies[0]["message"]
    assert msg["content"] == "Part1 Part2 Part3"
    assert msg["first_word_ms"] is not None and msg["total_ms"] is not None
    pool.close_all()


def test_work_turn_with_empty_session_id_gets_recap_including_own_earlier_answers(tmp_path: Path):
    """Gemini returns an empty session_id on work turns, so subsequent work turns MUST receive a DB recap including its own earlier work."""
    oneshot = {a: RecordingOneShotAdapter(a) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=oneshot, gpt_mode="codex"))
    db = Database(tmp_path / "work_recap.db")
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex"))

    pid = client.post(
        "/api/projects",
        json={
            "name": "Work Recap",
            "folder": str(tmp_path / "wr"),
            "brief": "Build page",
            "roles": {"planner": "gemini", "builder": "gemini", "checker_1": "claude", "checker_2": "none"},
        },
    ).json()["id"]

    r1 = client.post(f"/api/projects/{pid}/plan")
    assert r1.status_code == 200
    ap_id = r1.json()["state"]["approvals"][0]["id"]
    # Gemini returned session_id="" on Plan; on Approve -> Build, Gemini MUST receive a recap INCLUDING its own Plan!
    r2 = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r2.status_code == 200
    build_calls = [c for c in oneshot["gemini"].calls if c["role"] == "build"]
    assert len(build_calls) == 1
    assert "Plan using context." in build_calls[0]["prompt"]


def test_warm_starts_only_chosen_ai_zero_tokens_and_code_version_is_computed_once(tmp_path: Path, monkeypatch):
    import app.main as main_mod

    started_agents: list[str] = []

    def factory(agent: str, model: str, system_prompt: str):
        w = RecordingWorker(agent, model)
        started_agents.append(agent)
        return w

    versions = iter(["aaaa1111bbbb2222", "cccc3333dddd4444"])
    monkeypatch.setattr(main_mod, "compute_code_version", lambda root=None: next(versions))

    oneshot = {a: RecordingOneShotAdapter(a) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=oneshot, gpt_mode="codex"))
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=factory)
    db = Database(tmp_path / "warm.db")
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex", chat_pool=pool))

    # /api/health MUST keep the startup code_version across calls (never recalculate per request!)
    assert client.get("/api/health").json()["code_version"] == "aaaa1111bbbb2222"
    assert client.get("/api/health").json()["code_version"] == "aaaa1111bbbb2222"

    pid = client.post("/api/projects", json={"name": "Warm Test", "folder": str(tmp_path / "wt"), "brief": "B"}).json()["id"]
    r_w = client.post(f"/api/projects/{pid}/warm")
    assert r_w.status_code == 200
    assert r_w.json()["agent"] == "gpt"

    deadline = time.time() + 2.0
    while not started_agents and time.time() < deadline:
        time.sleep(0.02)
    assert started_agents == ["gpt"]
    # Zero turns / zero tokens sent during warm!
    assert client.get(f"/api/projects/{pid}").json()["stats"]["total_turns"] == 0
    pool.close_all()
