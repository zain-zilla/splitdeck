from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.adapters import AdapterResult, ClaudeAdapter, CodexAdapter, GeminiAdapter
from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.models_catalog import (
    ModelCatalogCache,
    extract_claude_reported_model,
    parse_agy_models_output,
    parse_codex_model_list,
    resolve_model_and_effort,
)
from app.runners import RunResult


SAMPLE_AGY_MODELS = """
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
""".strip()

SAMPLE_CODEX_LIST = {
    "jsonrpc": "2.0",
    "id": 2,
    "result": {
        "data": [
            {
                "id": "gpt-6.3-astra",
                "model": "gpt-6.3-astra",
                "displayName": "GPT-6.3-Astra",
                "hidden": False,
                "isDefault": True,
                "defaultReasoningEffort": "low",
                "supportedReasoningEfforts": [
                    {"reasoningEffort": "low", "description": "Fast"},
                    {"reasoningEffort": "medium", "description": "Balanced"},
                    {"reasoningEffort": "high", "description": "Deep"},
                ],
            },
            {
                "id": "hidden-model",
                "model": "hidden-model",
                "displayName": "Hidden",
                "hidden": True,
                "supportedReasoningEfforts": [],
            },
        ]
    },
}


class RecordingRunner:
    def __init__(self, *, fail_agents: dict[str, str] | None = None, report_models: dict[str, str] | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.fail_agents = dict(fail_agents or {})
        self.report_models = dict(report_models or {})

    def run(
        self,
        agent: str,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool = False,
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        effort: str = "",
    ) -> RunResult:
        self.calls.append(
            {
                "agent": agent,
                "model": model,
                "effort": effort,
                "allow_edits": allow_edits,
                "prompt": prompt,
            }
        )
        if agent in self.fail_agents:
            return RunResult(ok=False, text="", model="", strength=effort, error=self.fail_agents[agent])
        reported = self.report_models.get(agent, model)
        text = f"[{agent}] reply\nSCORE: 9/10\nVERDICT: PASS"
        return RunResult(ok=True, text=text, model=reported, strength=effort, session_id=f"s-{agent}")


class FakePoolWorker:
    def __init__(
        self,
        agent: str,
        model: str,
        effort: str = "",
        *,
        block_first: threading.Event | None = None,
        entered_first: threading.Event | None = None,
    ) -> None:
        self.agent = agent
        self.model = model
        self.effort = effort
        self.alive = True
        self.closed = False
        self.prompts: list[str] = []
        self._block_first = block_first
        self._entered_first = entered_first

    def start(self) -> None:
        self.alive = True

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def close(self) -> None:
        self.closed = True
        self.alive = False

    def cancel_active(self) -> None:
        self.close()

    def send_turn(self, prompt: str, on_delta=None, cancel_event=None, timeout_sec: float = 120.0) -> ChatTurnResult:
        self.prompts.append(prompt)
        if self._entered_first is not None:
            self._entered_first.set()
        if self._block_first is not None:
            self._block_first.wait(timeout=5)
            self._block_first = None
        if on_delta:
            on_delta("ok")
        return ChatTurnResult(
            ok=True,
            text=f"{self.agent}({self.model}/{self.effort})",
            model=self.model,
            strength=self.effort,
            first_word_ms=10,
            total_ms=20,
        )


def test_auto_provenance_survives_reload(tmp_path: Path) -> None:
    path = tmp_path / "auto.db"
    db = Database(path)
    db.create_project("Auto", str(tmp_path), [], "Test")
    client = TestClient(create_app(db=db, runner=RecordingRunner(report_models={"gemini": ""})))
    for model, strength in [("gemini-4-neon", "high"), ("auto", "auto")]:
        prefs = {"gemini": {"model": model, "strength": strength}}
        assert client.patch("/api/projects/1/settings", json={"model_prefs": prefs}).is_success
        assert client.post("/api/projects/1/chat", json={"target": "gemini", "text": "hello"}).is_success
    replies = [m for m in Database(path).get_messages(1) if m["sender"] == "gemini"]
    assert [m["used_auto"] for m in replies] == [0, 1]
    assert not replies[-1]["model"]


def test_catalog_parsers_real_shapes_without_guessing() -> None:
    gem = parse_agy_models_output(SAMPLE_AGY_MODELS)
    neon = next(m for m in gem if m["id"] == "gemini-4-neon")
    assert neon["label"] == "Gemini Neon"
    assert neon["strengths"] == ["low", "medium", "high", "xhigh"]
    assert neon["slug_by_strength"]["high"] == "gemini-4-neon-high"

    carbon = next(m for m in gem if m["id"] == "gemini-4-carbon")
    assert carbon["strengths"] == ["low", "high"]  # no invented medium/xhigh

    orch = next(m for m in gem if m["id"] == "gemini-pro-orchestrator-neon")
    assert orch["strengths"] == []

    gpt = parse_codex_model_list(SAMPLE_CODEX_LIST)
    assert len(gpt) == 1
    assert gpt[0]["id"] == "gpt-6.3-astra"
    assert gpt[0]["label"] == "GPT-6.3-Astra"
    assert gpt[0]["strengths"] == ["low", "medium", "high"]


def test_resolve_model_and_effort_auto_vs_overrides_and_speaker() -> None:
    catalog = {
        "claude": [{"id": "sonnet", "label": "Sonnet", "strengths": ["low", "medium", "high"]}],
        "gemini": parse_agy_models_output(SAMPLE_AGY_MODELS),
        "gpt": parse_codex_model_list(SAMPLE_CODEX_LIST),
    }

    # Missing Claude entries must still pin an economical model.
    assert resolve_model_and_effort("claude", "chat", "hi", None, catalog, is_persistent_chat=True) == ("haiku", "")
    assert resolve_model_and_effort("claude", "chat", "please @opus help", None, catalog, is_persistent_chat=True) == ("opus", "")
    assert resolve_model_and_effort("gpt", "chat", "hi", None, catalog, is_persistent_chat=True) == ("gpt-default", "low")
    assert resolve_model_and_effort("gpt", "plan", "hi", None, catalog, is_persistent_chat=False) == ("gpt-default", "medium")
    assert resolve_model_and_effort("gemini", "chat", "hi", None, catalog, is_persistent_chat=True) == ("gemini-4-neon-low", "")

    # Overrides
    prefs = {
        "claude": {"model": "sonnet", "strength": "high"},
        "gemini": {"model": "gemini-4-neon", "strength": "xhigh"},
        "gpt": {"model": "gpt-6.3-astra", "strength": "high"},
    }
    assert resolve_model_and_effort("claude", "chat", "hi", prefs, catalog, is_persistent_chat=True) == ("sonnet", "high")
    # @opus still overrides Claude for that single message while keeping chosen effort
    assert resolve_model_and_effort("claude", "chat", "@opus deep check", prefs, catalog, is_persistent_chat=True) == ("opus", "high")
    # Gemini suffixed slug resolves to full slug with EMPTY effort so two strengths are NEVER sent!
    assert resolve_model_and_effort("gemini", "chat", "hi", prefs, catalog, is_persistent_chat=True) == ("gemini-4-neon-xhigh", "")
    # Non-suffixed Gemini slug passes effort
    orch_prefs = {"gemini": {"model": "gemini-pro-orchestrator-neon", "strength": "high"}}
    assert resolve_model_and_effort("gemini", "chat", "hi", orch_prefs, catalog) == ("gemini-pro-orchestrator-neon", "high")
    # GPT passes both model and strength
    assert resolve_model_and_effort("gpt", "chat", "hi", prefs, catalog, is_persistent_chat=True) == ("gpt-6.3-astra", "high")

    # Speaker ALWAYS keeps its own small fast Auto setting!
    assert resolve_model_and_effort("claude", "speaker_summary", "hi", prefs, catalog, is_persistent_chat=True) == ("haiku", "")
    assert resolve_model_and_effort("gpt", "speaker_summary", "hi", prefs, catalog, is_persistent_chat=True) == ("gpt-default", "low")


def test_adapters_build_real_cli_flags_for_model_and_effort(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr("shutil.which", lambda name: name)
    # Codex build_command
    codex = CodexAdapter()
    cmd_auto = codex.build_command("codex", mode="read", model="gpt-default", cwd=str(tmp_path), session_id="", extra_dirs=None, effort="")
    assert "--model" not in cmd_auto and "--effort" not in cmd_auto
    cmd_hi = codex.build_command("codex", mode="read", model="gpt-6.3-astra", cwd=str(tmp_path), session_id="", extra_dirs=None, effort="high")
    assert "--model" in cmd_hi and "gpt-6.3-astra" in cmd_hi
    assert "--effort" in cmd_hi and "high" in cmd_hi

    # ClaudeAdapter: captures real stream-json reported model and passes --effort only when set
    captured_cmds: list[list[str]] = []

    class FakeProc:
        def __init__(self, stdout: str) -> None:
            self.returncode = 0
            self.stdout = stdout
            self.stderr = ""

    def fake_run(cmd, **kwargs):
        captured_cmds.append(list(cmd))
        if "claude" in cmd[0]:
            stream = "\n".join(
                [
                    json.dumps({"type": "system", "subtype": "init", "model": "claude-sonnet-4-5-20250929"}),
                    json.dumps({"type": "result", "result": "hello", "session_id": "cs1"}),
                ]
            )
            return FakeProc(stream)
        return FakeProc("ok")

    monkeypatch.setattr("app.adapters._run_cli", fake_run)

    claude = ClaudeAdapter()
    res_auto = claude.send("hi", role="chat", mode="read", model="haiku", work_dir=str(tmp_path), effort="")
    assert res_auto.ok and res_auto.model == "claude-sonnet-4-5-20250929" and res_auto.strength == ""
    assert "--effort" not in captured_cmds[-1]

    res_hi = claude.send("hi", role="chat", mode="read", model="sonnet", work_dir=str(tmp_path), effort="high")
    assert res_hi.ok and res_hi.model == "claude-sonnet-4-5-20250929" and res_hi.strength == "high"
    assert "--effort" in captured_cmds[-1] and "high" in captured_cmds[-1]

    # GeminiAdapter: suffixed slug never adds --effort; non-suffixed adds --effort
    gem = GeminiAdapter()
    g1 = gem.send("hi", role="chat", mode="read", model="gemini-4-neon-high", work_dir=str(tmp_path), effort="high")
    assert g1.ok and g1.model == "gemini-4-neon-high" and g1.strength == "high"
    assert "--model" in captured_cmds[-1] and "gemini-4-neon-high" in captured_cmds[-1]
    assert "--effort" not in captured_cmds[-1]

    g2 = gem.send("hi", role="chat", mode="read", model="gemini-pro-orchestrator-neon", work_dir=str(tmp_path), effort="high")
    assert g2.ok and g2.model == "gemini-pro-orchestrator-neon" and g2.strength == "high"
    assert "--effort" in captured_cmds[-1] and "high" in captured_cmds[-1]

    g3 = gem.send("hi", role="chat", mode="read", model="gemini-default", work_dir=str(tmp_path), effort="")
    assert g3.ok and g3.model == "" and g3.strength == ""
    assert "--model" not in captured_cmds[-1] and "--effort" not in captured_cmds[-1]

    assert extract_claude_reported_model([{"type": "assistant", "message": {"model": "claude-opus-4"}}]) == "claude-opus-4"


def test_model_and_strength_reach_chat_tools_plan_fix_and_speaker_stays_auto(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    runner = RecordingRunner(report_models={"claude": "claude-sonnet-4-5", "gemini": "", "gpt": "gpt-6.3-astra"})
    catalog = ModelCatalogCache(
        gpt_mode="codex",
        gemini_fetcher=lambda: parse_agy_models_output(SAMPLE_AGY_MODELS),
        gpt_fetcher=lambda: parse_codex_model_list(SAMPLE_CODEX_LIST),
        auto_fetch=False,
    )
    catalog._gemini = parse_agy_models_output(SAMPLE_AGY_MODELS)
    catalog._gpt = parse_codex_model_list(SAMPLE_CODEX_LIST)
    catalog._loaded = True

    app = create_app(db=db, runner=runner, gpt_mode="codex", model_catalog=catalog)
    client = TestClient(app)

    cat_resp = client.get("/api/models").json()
    assert len(cat_resp["claude"]) >= 3
    assert any(m["id"] == "gemini-4-neon" for m in cat_resp["gemini"])
    assert any(m["id"] == "gpt-6.3-astra" for m in cat_resp["gpt"])

    proj_dir = tmp_path / "demo"
    proj_dir.mkdir()
    proj = client.post(
        "/api/projects",
        json={"name": "ModelTest", "folder": str(proj_dir), "brief": "Test models"},
    ).json()
    pid = proj["id"]

    # Save overrides per project
    r = client.patch(
        f"/api/projects/{pid}/settings",
        json={
            "model_prefs": {
                "claude": {"model": "sonnet", "strength": "high"},
                "gemini": {"model": "gemini-4-neon", "strength": "high"},
                "gpt": {"model": "gpt-6.3-astra", "strength": "medium"},
            }
        },
    )
    assert r.status_code == 200
    assert r.json()["state"]["project"]["model_prefs"]["claude"] == {"model": "sonnet", "strength": "high"}

    # 1. Chat with use_tools=True
    runner.calls.clear()
    client.post(f"/api/projects/{pid}/chat", json={"text": "check files", "target": "claude", "use_tools": True})
    assert runner.calls[-1]["model"] == "sonnet" and runner.calls[-1]["effort"] == "high"

    # 2. @all + speaker summary: Claude/Gemini/GPT get overrides, Speaker keeps Auto!
    runner.calls.clear()
    client.post(f"/api/projects/{pid}/chat", json={"text": "compare", "target": "all"})
    by_agent = [c for c in runner.calls]
    claude_calls = [c for c in by_agent if c["agent"] == "claude"]
    assert any(c["model"] == "sonnet" and c["effort"] == "high" for c in claude_calls)
    # Speaker is claude by default on new projects -> speaker summary must use haiku + empty effort!
    assert any(c["model"] == "haiku" and c["effort"] == "" for c in claude_calls)
    gem_call = next(c for c in by_agent if c["agent"] == "gemini")
    assert gem_call["model"] == "gemini-4-neon-high" and gem_call["effort"] == ""
    gpt_call = next(c for c in by_agent if c["agent"] == "gpt")
    assert gpt_call["model"] == "gpt-6.3-astra" and gpt_call["effort"] == "medium"

    # 3. Plan + Check + Approve + Fix Loop receive chosen models and strengths
    runner.calls.clear()
    plan_res = client.post(f"/api/projects/{pid}/plan").json()
    assert any(c["agent"] == "claude" and c["model"] == "sonnet" and c["effort"] == "high" for c in runner.calls)
    assert any(c["agent"] == "gpt" and c["model"] == "gpt-6.3-astra" and c["effort"] == "medium" for c in runner.calls)

    ap_id = plan_res["state"]["approvals"][0]["id"]
    runner.calls.clear()
    client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert any(c["agent"] == "gemini" and c["model"] == "gemini-4-neon-high" and c["effort"] == "" for c in runner.calls)

    runner.calls.clear()
    client.post(f"/api/projects/{pid}/fix")
    assert any(c["agent"] == "gemini" and c["model"] == "gemini-4-neon-high" for c in runner.calls)
    assert any(c["agent"] == "claude" and c["model"] == "sonnet" and c["effort"] == "high" for c in runner.calls)


def test_change_strength_restarts_only_that_ai_keeps_history_and_never_interrupts_active(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()

    created: list[FakePoolWorker] = []
    block_ev = threading.Event()
    entered_ev = threading.Event()
    block_next_claude = {"flag": False}

    def factory(agent: str, model: str, system_prompt: str, effort: str = "") -> FakePoolWorker:
        w = FakePoolWorker(
            agent,
            model,
            effort,
            block_first=block_ev if (agent == "claude" and block_next_claude["flag"]) else None,
            entered_first=entered_ev if (agent == "claude" and block_next_claude["flag"]) else None,
        )
        created.append(w)
        return w

    pool = ChatSessionPool(gpt_mode="codex", worker_factory=factory)
    app = create_app(db=db, runner=RecordingRunner(), gpt_mode="codex", chat_pool=pool)
    client = TestClient(app)

    proj = client.post("/api/projects", json={"name": "RestartTest", "folder": str(proj_dir), "brief": "Memory"}).json()
    pid = proj["id"]

    # Chat with both claude and gpt -> 2 live workers
    client.post(f"/api/projects/{pid}/chat", json={"text": "my secret word is mango", "target": "claude"})
    client.post(f"/api/projects/{pid}/chat", json={"text": "hi gpt", "target": "gpt"})
    claude_w1 = next(w for w in created if w.agent == "claude")
    gpt_w1 = next(w for w in created if w.agent == "gpt")
    assert not claude_w1.closed and not gpt_w1.closed

    # Change ONLY Claude strength to high -> ONLY Claude worker closes; GPT stays alive!
    client.patch(f"/api/projects/{pid}/settings", json={"model_prefs": {"claude": {"model": "sonnet", "strength": "high"}}})
    assert claude_w1.closed is True
    assert gpt_w1.closed is False

    # Next Claude message starts fresh worker with sonnet/high and receives DB recap containing "mango"!
    block_next_claude["flag"] = True
    t = threading.Thread(
        target=lambda: client.post(f"/api/projects/{pid}/chat", json={"text": "what was my word?", "target": "claude"})
    )
    t.start()
    assert entered_ev.wait(timeout=3), "Claude second turn did not start"

    claude_w2 = [w for w in created if w.agent == "claude"][-1]
    assert claude_w2.model == "sonnet" and claude_w2.effort == "high"
    assert "mango" in claude_w2.prompts[0]

    # While claude_w2 is actively running, change strength to xhigh -> MUST NOT interrupt claude_w2!
    r = client.patch(f"/api/projects/{pid}/settings", json={"model_prefs": {"claude": {"model": "sonnet", "strength": "xhigh"}}})
    assert r.status_code == 200
    assert claude_w2.closed is False

    # Release running turn -> completes cleanly; NEXT turn restarts with xhigh + recap
    block_next_claude["flag"] = False
    block_ev.set()
    t.join(timeout=5)
    assert not t.is_alive()

    client.post(f"/api/projects/{pid}/chat", json={"text": "and again?", "target": "claude"})
    claude_w3 = [w for w in created if w.agent == "claude"][-1]
    assert claude_w2.closed is True
    assert claude_w3.model == "sonnet" and claude_w3.effort == "xhigh"
    assert "mango" in claude_w3.prompts[0]
    assert gpt_w1.closed is False


def test_refused_model_shows_plain_error_and_never_switches_silently(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    runner = RecordingRunner(fail_agents={"claude": "Model 'nonexistent-model' is not available on your plan."})
    app = create_app(db=db, runner=runner, gpt_mode="codex")
    client = TestClient(app)

    proj_dir = tmp_path / "refuse"
    proj_dir.mkdir()
    proj = client.post("/api/projects", json={"name": "RefuseTest", "folder": str(proj_dir), "brief": "Test"}).json()
    pid = proj["id"]

    client.patch(
        f"/api/projects/{pid}/settings",
        json={"model_prefs": {"claude": {"model": "nonexistent-model", "strength": "high"}}},
    )
    resp = client.post(f"/api/projects/{pid}/chat", json={"text": "hello", "target": "claude"}).json()
    assert resp["ok"] is False

    state = client.get(f"/api/projects/{pid}").json()
    # Must NEVER switch back to Auto silently
    assert state["project"]["model_prefs"]["claude"] == {"model": "nonexistent-model", "strength": "high"}
    err_msgs = [m for m in state["messages"] if m["kind"] == "error"]
    assert err_msgs and "nonexistent-model" in err_msgs[-1]["content"]


def test_old_db_migration_backs_up_and_leaves_old_turns_without_guessed_strength(tmp_path: Path) -> None:
    db_path = tmp_path / "splitdeck.db"
    # Create an old v0.3 schema DB without model_prefs_json or strength columns
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            folder TEXT NOT NULL,
            extra_folders TEXT NOT NULL DEFAULT '[]',
            brief TEXT NOT NULL,
            stage TEXT NOT NULL DEFAULT 'ready',
            active_agent TEXT DEFAULT '',
            active_model TEXT DEFAULT '',
            last_review_score INTEGER DEFAULT NULL,
            role_planner TEXT NOT NULL DEFAULT 'claude',
            role_builder TEXT NOT NULL DEFAULT 'gemini',
            role_checker_1 TEXT NOT NULL DEFAULT 'claude',
            role_checker_2 TEXT NOT NULL DEFAULT 'gpt',
            speaker TEXT NOT NULL DEFAULT 'claude',
            last_gate_json TEXT DEFAULT NULL,
            baseline_manifest_json TEXT DEFAULT NULL,
            auto_summary INTEGER NOT NULL DEFAULT 1,
            last_chat_target TEXT NOT NULL DEFAULT 'gpt',
            created_at TEXT NOT NULL
        );
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            sender TEXT NOT NULL,
            content TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            model TEXT DEFAULT '',
            first_word_ms INTEGER DEFAULT NULL,
            total_ms INTEGER DEFAULT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE turns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            agent TEXT NOT NULL,
            model TEXT NOT NULL,
            phase TEXT NOT NULL,
            delta_chars INTEGER NOT NULL DEFAULT 0,
            full_chars INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            ok INTEGER NOT NULL DEFAULT 1,
            error TEXT DEFAULT '',
            created_at TEXT NOT NULL
        );
        INSERT INTO projects (name, folder, brief, created_at) VALUES ('OldProj', '/tmp/old', 'Brief', '2026-01-01T00:00:00Z');
        INSERT INTO messages (project_id, sender, content, kind, model, created_at) VALUES (1, 'claude', 'Old reply', 'chat', 'haiku', '2026-01-01T00:01:00Z');
        INSERT INTO turns (project_id, agent, model, phase, created_at) VALUES (1, 'claude', 'haiku', 'chat', '2026-01-01T00:01:00Z');
        """
    )
    conn.commit()
    conn.close()

    migrated = Database(db_path)
    backups = list(tmp_path.glob("splitdeck.db.bak-*"))
    assert len(backups) == 1

    proj = migrated.get_project(1)
    assert proj is not None
    assert proj["model_prefs"]["claude"] == {"model": "auto", "strength": "auto"}
    msgs = migrated.get_messages(1)
    assert msgs[0]["model"] == "haiku"
    assert msgs[0]["strength"] == ""  # old turns show NO strength, never a guessed one!
