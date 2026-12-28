from __future__ import annotations

import base64
import json
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from app.chat_sessions import QUICK_CHAT_SYSTEM_PROMPT, ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.protocol import _build_role_rules, strip_missing_prefix
from app.runners import RunResult
from app.voice import clean_text_for_coach, clean_text_for_speech


class _FakeWorker:
    def __init__(self, agent: str, model: str, reply_fn) -> None:
        self.agent = agent
        self.model = model
        self.reply_fn = reply_fn
        self.alive = True
        self.closed = False

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def start(self) -> None:
        self.alive = True

    def send_turn(self, prompt: str, *, on_delta=None, cancel_event=None) -> ChatTurnResult:
        out = self.reply_fn(self.agent, prompt)
        if callable(on_delta):
            on_delta(out)
        return ChatTurnResult(
            ok=True,
            text=out,
            model=self.model,
            session_id=f"sess-{self.agent}",
            usage={"input_tokens": 10, "output_tokens": 12, "cache_read_tokens": 0},
            first_word_ms=8,
            total_ms=20,
        )

    def close(self) -> None:
        self.closed = True
        self.alive = False


class _FakeRunner:
    def __init__(self, reply_fn) -> None:
        self.reply_fn = reply_fn
        self.calls: list[dict] = []

    def run(
        self,
        *,
        agent: str,
        prompt: str,
        model: str = "",
        work_dir: str = "",
        allow_edits: bool = False,
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        effort: str = "",
        **_kwargs,
    ) -> RunResult:
        self.calls.append({"agent": agent, "prompt": prompt, "allow_edits": allow_edits})
        text = self.reply_fn(agent, prompt, allow_edits)
        return RunResult(
            ok=True,
            text=text,
            session_id=session_id or f"sess-{agent}",
            model=model or f"fake-{agent}",
            input_tokens=10,
            output_tokens=12,
            cache_read_tokens=0,
            is_fake=True,
        )


def test_point1_strip_missing_prefix_and_prompts():
    assert strip_missing_prefix("MISSING: What gear do you use?") == "What gear do you use?"
    assert strip_missing_prefix("- MISSING: What port?") == "- What port?"
    assert strip_missing_prefix("1. **MISSING:** What port?") == "1. What port?"
    assert strip_missing_prefix("**MISSING**: What port?") == "What port?"
    assert strip_missing_prefix("**MISSING: What port?**") == "**What port?**"
    assert strip_missing_prefix("Sure! MISSING: Which synth?") == "Sure! Which synth?"
    assert strip_missing_prefix("- Missing: a backup") == "- Missing: a backup"
    assert strip_missing_prefix("Missing: a backup") == "Missing: a backup"
    assert strip_missing_prefix("The config is missing: a key") == "The config is missing: a key"
    fenced = "```txt\nMISSING: Keep inside code block\n```\nMISSING: Ask outside code block?"
    assert strip_missing_prefix(fenced) == "```txt\nMISSING: Keep inside code block\n```\nAsk outside code block?"

    # Voice strips uppercase MISSING: while keeping the question itself, and keeps normal-case "Missing:"
    spoken, blocked, _ = clean_text_for_speech("MISSING: What gear do you use?", tone="friendly")
    assert not blocked
    assert spoken == "What gear do you use?"

    spoken_keep, blocked_keep, _ = clean_text_for_speech("- Missing: a backup", tone="friendly")
    assert not blocked_keep
    assert "Missing: a backup" in spoken_keep

    c_disp, c_tts, c_blocked, _ = clean_text_for_coach("MISSING: What tempo do you want?")
    assert not c_blocked
    assert "MISSING" not in c_disp
    assert "MISSING" not in c_tts
    assert "What tempo do you want?" in c_disp

    c_keep_disp, c_keep_tts, _, _ = clean_text_for_coach("- Missing: a backup")
    assert "Missing: a backup" in c_keep_disp
    assert "Missing: a backup" in c_keep_tts

    # Chat prompts do NOT tell AIs to output MISSING:
    assert "MISSING:" not in QUICK_CHAT_SYSTEM_PROMPT
    proj = {"name": "Demo", "folder": "C:/demo"}
    assert "MISSING:" not in _build_role_rules("claude", "chat", proj, quick_chat_no_tools=True)
    assert "MISSING:" not in _build_role_rules("claude", "chat_tools", proj, quick_chat_no_tools=False)
    for work_phase in ("plan", "review_plan", "build", "review_build", "fix"):
        assert "MISSING:" in _build_role_rules("claude", work_phase, proj)
    for work_phase in ("build", "fix"):  # agy ends the whole turn when a command is blocked
        assert "never start a terminal command" in _build_role_rules("gemini", work_phase, proj)
        assert "terminal command" not in _build_role_rules("claude", work_phase, proj)


def test_point1_3_5_backend_chat_vs_work_and_dismiss(tmp_path: Path):
    db = Database(tmp_path / "qq.db")
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()

    def runner_reply(agent: str, prompt: str, allow_edits: bool) -> str:
        if "PHASE: PLAN" in prompt:
            return "Plan ready.\nMISSING: Which port should staging use?"
        if "PHASE: REVIEW PLAN" in prompt:
            return "Looks good.\nMISSING: What domain name?\nSCORE: 9/10\nREADY TO APPROVE"
        if "PHASE: BUILD" in prompt:
            (proj_dir / "out.txt").write_text("built", encoding="utf-8")
            return "Built out.txt.\nMISSING: Confirm deploy folder?"
        if "PHASE: REVIEW BUILD" in prompt:
            return "Checked.\nMISSING: Confirm SSL cert?\nSCORE: 8/10\nSAFE TO MERGE"
        if "PHASE: FIX" in prompt:
            return "Fixed.\nMISSING: Confirm backup schedule?"
        if "TEAM SPEAKER" in prompt:
            return "We are ready.\nMISSING: Should never make a card?"
        # Chat reply (both quick chat & Use tools chat)
        return "Good question.\nMISSING: Which synth should we use?"

    runner = _FakeRunner(runner_reply)
    pool = ChatSessionPool(
        worker_factory=lambda ag, model, *_a, **_kw: _FakeWorker(
            ag,
            model or f"fake-{ag}",
            lambda _ag, _p: "- Missing: a backup\nMISSING: What gear do you use?",
        )
    )
    app = create_app(db=db, runner=runner, chat_pool=pool, allow_fake_gpt_gate=True)
    client = TestClient(app)

    proj = client.post(
        "/api/projects",
        json={
            "name": "Quiet Test",
            "folder": str(proj_dir),
            "extra_folders": [],
            "brief": "Test quiet questions",
            "roles": {"planner": "claude", "builder": "gemini", "checker_1": "claude", "checker_2": "none"},
        },
    ).json()
    pid = proj["id"]

    # 1a. Quick chat (persistent pool) makes NO cards, strips uppercase MISSING:, keeps "- Missing: a backup"
    r_quick = client.post(f"/api/projects/{pid}/chat", json={"text": "Help me pick a drum kit", "target": "claude"})
    assert r_quick.status_code == 200
    st = r_quick.json()["state"]
    assert st["missing_cards"] == []
    last_chat = [m for m in st["messages"] if m["sender"] == "claude" and m["kind"] == "chat"][-1]
    assert "MISSING:" not in last_chat["content"]
    assert "- Missing: a backup" in last_chat["content"]
    assert "What gear do you use?" in last_chat["content"]

    # 1b. "Use tools" chat (one-shot) ALSO makes NO cards and strips MISSING: while keeping the question
    r_tools = client.post(
        f"/api/projects/{pid}/chat",
        json={"text": "Check the synth options", "target": "claude", "use_tools": True},
    )
    assert r_tools.status_code == 200
    st = r_tools.json()["state"]
    assert st["missing_cards"] == []
    last_tools = [m for m in st["messages"] if m["sender"] == "claude" and m["kind"] == "chat"][-1]
    assert "MISSING" not in last_tools["content"].upper()
    assert "Which synth should we use?" in last_tools["content"]

    # 1c. Plan + review_plan DO make missing cards!
    r_plan = client.post(f"/api/projects/{pid}/plan")
    assert r_plan.status_code == 200
    st = r_plan.json()["state"]
    qs = [c["question"] for c in st["missing_cards"]]
    assert "Which port should staging use?" in qs
    assert "What domain name?" in qs
    assert len(st["approvals"]) == 1

    # 5. Answering a real fact works as before (saves answer + posts missing_answer message)
    card_answer = st["missing_cards"][0]
    msg_count_before_answer = len(st["messages"])
    r_ans = client.post(f"/api/projects/{pid}/missing/{card_answer['id']}", json={"answer": "Port 8080"})
    assert r_ans.status_code == 200
    assert r_ans.json()["card"]["resolved"] == 1
    assert r_ans.json()["card"]["answer"] == "Port 8080"
    assert len(r_ans.json()["state"]["messages"]) == msg_count_before_answer + 1
    assert r_ans.json()["state"]["messages"][-1]["kind"] == "missing_answer"

    # 3a. Dismissing a single question closes it, saves NO fact, writes NO message to AIs
    card_dismiss = st["missing_cards"][1]
    msg_count_before_dismiss = len(r_ans.json()["state"]["messages"])
    r_dis = client.post(f"/api/projects/{pid}/missing/{card_dismiss['id']}/dismiss")
    assert r_dis.status_code == 200
    assert r_dis.json()["card"]["resolved"] == 1
    assert r_dis.json()["card"]["answer"] == ""
    assert len(r_dis.json()["state"]["messages"]) == msg_count_before_dismiss

    # 1d. Build + review_build + fix also create missing cards
    ap_id = st["approvals"][0]["id"]
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200
    open_after_build = [c for c in r_app.json()["state"]["missing_cards"] if not c["resolved"]]
    assert {c["question"] for c in open_after_build} == {"Confirm deploy folder?", "Confirm SSL cert?"}

    r_fix = client.post(f"/api/projects/{pid}/fix")
    assert r_fix.status_code == 200
    open_after_fix = [c for c in r_fix.json()["state"]["missing_cards"] if not c["resolved"]]
    assert len(open_after_fix) == 3

    # 3b. Dismiss all closes all 3 open cards, writes NO message, and preserves previously answered fact!
    msgs_before_all = len(r_fix.json()["state"]["messages"])
    r_all = client.post(f"/api/projects/{pid}/missing/dismiss-all")
    assert r_all.status_code == 200
    assert r_all.json()["dismissed"] == 3
    st_after_all = r_all.json()["state"]
    assert len(st_after_all["messages"]) == msgs_before_all
    assert [c for c in st_after_all["missing_cards"] if not c["resolved"]] == []
    answered_row = next(c for c in st_after_all["missing_cards"] if c["id"] == card_answer["id"])
    assert answered_row["answer"] == "Port 8080"
    for c in st_after_all["missing_cards"]:
        if c["id"] != card_answer["id"]:
            assert c["answer"] == ""


def _find_browser() -> str | None:
    for p in [
        shutil.which("google-chrome"),
        shutil.which("chrome"),
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ]:
        if p and Path(p).exists():
            return p
    return None


def _silent_mp3_frames(count: int = 12) -> bytes:
    frame = bytes([0xFF, 0xFB, 0x90, 0x64]) + bytes(413)
    return frame * count


@pytest.mark.skipif(shutil.which("node") is None or _find_browser() is None, reason="Node or Chrome/Edge not installed")
def test_quiet_questions_real_browser(tmp_path: Path):
    browser = _find_browser()
    assert browser is not None

    db = Database(tmp_path / "qq_browser.db")
    proj_dir = tmp_path / "demo_proj"
    proj_dir.mkdir()
    p = db.create_project(
        "Team Test",
        str(proj_dir),
        [],
        "Verify quiet questions across 829x1036, 907x1053, and 390x844",
        roles={"planner": "claude", "builder": "gemini", "checker_1": "gpt", "checker_2": "none"},
    )

    def runner_reply(agent: str, prompt: str, allow_edits: bool) -> str:
        if "PHASE: PLAN" in prompt:
            return (
                "Plan ready.\n"
                "MISSING: Which folder should exports go into?\n"
                "MISSING: What BPM should the default loop use?"
            )
        if "PHASE: REVIEW PLAN" in prompt:
            return (
                "Plan checked.\n"
                "MISSING: Which sample rate do you prefer?\n"
                "SCORE: 9/10\nREADY TO APPROVE"
            )
        return "Good question.\nMISSING: Which drum kit should we pick?"

    runner = _FakeRunner(runner_reply)
    pool = ChatSessionPool(
        worker_factory=lambda ag, model, *_a, **_kw: _FakeWorker(
            ag,
            model or f"fake-{ag}",
            lambda _ag, _p: "- Missing: a backup\nMISSING: What gear do you use?",
        )
    )

    # Mock ElevenLabs voice opener so we verify spoken text without any real ElevenLabs call or reading .env!
    env = tmp_path / ".env"
    env.write_text("ELEVENLABS_API_KEY=sk_fake_qq_test_123456\n", encoding="utf-8")
    voice_texts: list[str] = []

    class _FakeMp3Resp:
        def __init__(self) -> None:
            self._done = False

        def read1(self, _n: int = 16384) -> bytes:
            if self._done:
                return b""
            self._done = True
            return _silent_mp3_frames(10)

        def read(self, n: int = 16384) -> bytes:
            return self.read1(n)

        def close(self) -> None:
            pass

    def fake_voice_opener(req, timeout=25.0):
        body = json.loads(req.data.decode("utf-8"))
        voice_texts.append(body.get("text", ""))
        return _FakeMp3Resp()

    app = create_app(
        db=db,
        runner=runner,
        chat_pool=pool,
        env_path=env,
        voice_opener=fake_voice_opener,
        allow_fake_gpt_gate=True,
    )

    @app.get("/api/test/voice-texts")
    def _voice_texts():
        return {"texts": voice_texts}

    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.time() + 10
            while not server.started and time.time() < deadline:
                time.sleep(0.02)
            assert server.started
            script = Path(__file__).parent / "test_quiet_questions.js"
            res = subprocess.run(
                ["node", str(script), browser, str(tmp_path / "chrome_prof"), url],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if res.returncode != 0:
                pytest.fail(f"test_quiet_questions.js failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        finally:
            server.should_exit = True
            thread.join(timeout=5)
