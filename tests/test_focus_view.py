from __future__ import annotations

import base64
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.adapters import AdapterRegistry, AdapterResult
from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner


def _silent_mp3_frames(count: int = 30) -> bytes:
    frame = bytes([0xFF, 0xFB, 0x90, 0x64]) + bytes(413)
    return frame * count


def _build_char_alignment(text: str, start_sec: float = 0.0, step: float = 0.03) -> dict[str, list]:
    chars = list(text)
    return {
        "characters": chars,
        "character_start_times_seconds": [round(start_sec + i * step, 4) for i in range(len(chars))],
        "character_end_times_seconds": [round(start_sec + (i + 1) * step, 4) for i in range(len(chars))],
    }


class _FakeNdjsonResp:
    def __init__(self, objs: list[dict]) -> None:
        self._chunks = [(json.dumps(o) + "\n").encode("utf-8") for o in objs]
        self._i = 0

    def read1(self, _size: int = 16384) -> bytes:
        if self._i >= len(self._chunks):
            return b""
        out = self._chunks[self._i]
        self._i += 1
        return out

    def read(self, size: int = 16384) -> bytes:
        return self.read1(size)

    def close(self) -> None:
        pass


class _FakeWorker:
    def __init__(self, agent: str, model: str, reply: str) -> None:
        self.agent = agent
        self.model = model
        self.reply = reply
        self.alive = True
        self.closed = False

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def start(self) -> None:
        self.alive = True

    def send_turn(self, prompt: str, *, on_delta=None, cancel_event=None) -> ChatTurnResult:
        if callable(on_delta):
            on_delta(self.reply)
        return ChatTurnResult(
            ok=True,
            text=self.reply,
            model=self.model,
            session_id=f"sess-{self.agent}",
            input_tokens=10,
            output_tokens=14,
            cached_input_tokens=0,
            first_word_ms=10,
            total_ms=20,
        )

    def close(self) -> None:
        self.closed = True
        self.alive = False


class _FakeAdapter:
    def __init__(self, name: str, reply: str) -> None:
        self.name = name
        self.reply = reply

    def run(self, prompt: str, cwd: str, **kwargs) -> AdapterResult:
        return AdapterResult(
            ok=True,
            text=self.reply,
            model=f"fake-{self.name}",
            session_id=f"sess-{self.name}",
            input_tokens=12,
            output_tokens=18,
            cached_input_tokens=0,
            is_fake=True,
        )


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


@pytest.mark.skipif(shutil.which("node") is None or _find_browser() is None, reason="Node or Chrome/Edge not installed")
def test_focus_view_real_browser(tmp_path: Path):
    browser = _find_browser()
    assert browser is not None

    db = Database(tmp_path / "focus.db")
    proj_dir = tmp_path / "demo_proj"
    proj_dir.mkdir()
    p = db.create_project("Focus Room", str(proj_dir), [], "Test Focus view and approvals")

    # Seed round 1 with all 3 AIs + Host summary + 1 pending approval
    db.add_message(p["id"], "user", "Should we release version 0.4 today?", "chat")
    db.add_message(
        p["id"],
        "claude",
        "Version 0.4 looks clean and ready. The reading controls keep 7 to 1 contrast across all three papers.",
        "chat",
    )
    db.add_message(
        p["id"],
        "gemini",
        "All six screen sizes pass with zero text clipped or covered. Buttons stay 44 pixels or taller.",
        "chat",
    )
    db.add_message(
        p["id"],
        "gpt",
        "Focus view hides the busy chrome while keeping the message box and approvals one tap away.",
        "chat",
    )
    db.add_message(
        p["id"],
        "claude",
        (
            "All three agree version 0.4 is ready for your eye check. "
            "Reading settings keep high contrast and clean line widths on every screen size. "
            "One approval is waiting for your OK before we build."
        ),
        "speaker_summary",
    )
    db.create_approval(p["id"], "plan_approved", "Approve the version 0.4 release plan")

    env = tmp_path / ".env"
    env.write_text("ELEVENLABS_API_KEY=sk_fake_focus_key_123456\n", encoding="utf-8")
    chunk_mp3 = base64.b64encode(_silent_mp3_frames(30)).decode("ascii")

    def fake_voice_opener(req, timeout=25.0):
        body = json.loads(req.data.decode("utf-8"))
        tts_text = body["text"]
        n = len(tts_text)
        step = 2.0 / max(1, n)
        return _FakeNdjsonResp([
            {"audio_base64": chunk_mp3, "alignment": _build_char_alignment(tts_text, 0.0, step)},
            {"audio_base64": chunk_mp3, "alignment": None},
        ])

    replies = {
        "claude": "Fresh Claude answer arrived live inside Focus view.",
        "gemini": "Fresh Gemini answer arrived live inside Focus view.",
        "gpt": "Fresh GPT answer arrived live inside Focus view. Everything is ready.",
    }
    registry = AdapterRegistry(adapters={k: _FakeAdapter(k, v) for k, v in replies.items()})
    runner = CliAgentRunner(registry=registry)
    pool = ChatSessionPool(worker_factory=lambda ag, model, *_args, **_kw: _FakeWorker(ag, model or f"fake-{ag}", replies.get(ag, "OK")))

    app = create_app(db=db, runner=runner, chat_pool=pool, env_path=env, voice_opener=fake_voice_opener)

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
            script = Path(__file__).parent / "test_focus_view.js"
            shots_dir = os.environ.get("SPLITDECK_READING_SHOTS_DIR", "")
            cmd_args = ["node", str(script), browser, str(tmp_path / "chrome_prof"), url]
            if shots_dir:
                cmd_args.append(shots_dir)
            res = subprocess.run(cmd_args, capture_output=True, text=True, timeout=120)
            if res.returncode != 0:
                pytest.fail(f"test_focus_view.js failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        finally:
            server.should_exit = True
            thread.join(timeout=5)
