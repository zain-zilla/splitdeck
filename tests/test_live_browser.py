"""Live mode in a real browser. Pretend microphone, pretend ears, pretend AIs, no voice service."""
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.ears import Ears
from app.main import create_app

HERE = Path(__file__).parent
ANSWER = "A looper repeats what you play. You press once to record and once to play. That is all."


class Writer:
    """Writes word by word like a real AI. "slow please" as the newest words: 3 seconds of silence first."""

    def __init__(self, agent, model, system, effort=""):
        self.agent, self.model, self.strength, self.alive = agent, model, effort, False

    def is_alive(self):
        return self.alive

    def start(self):
        self.alive = True

    def send_turn(self, prompt, *, on_delta=None, cancel_event=None, files=None):
        for _ in range(60 if "slow please" in prompt[-1200:] else 0):
            if cancel_event and cancel_event.is_set():
                return ChatTurnResult(ok=False, text="", model=self.model, stopped=True)
            time.sleep(.05)
        for word in ANSWER.split(" "):
            if cancel_event and cancel_event.is_set():
                return ChatTurnResult(ok=False, text="", model=self.model, stopped=True)
            on_delta and on_delta(word + " ")
            time.sleep(.03)
        return ChatTurnResult(ok=True, text=ANSWER, model=self.model, first_word_ms=30, total_ms=500)

    def cancel_active(self):
        self.alive = False

    close = cancel_active


class Nothing:
    def run(self, *args, **kwargs):
        raise AssertionError("spoken questions use the quick chat")


def test_live_mode_browser(tmp_path):
    browser = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or shutil.which("chrome") or next(
        (p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                     r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe") if Path(p).is_file()), None)
    if not browser or not shutil.which("node"):
        pytest.skip("Needs Chrome and Node")
    db = Database(tmp_path / "live.db")
    db.create_project("Show", str(tmp_path), [], "test")
    ears = Ears(lambda: [sys.executable, str(HERE / "fake_ears.py")])

    def no_voice(*args, **kwargs):
        raise RuntimeError("tests must never call ElevenLabs")

    app = create_app(db=db, runner=Nothing(), ears=ears, voice_opener=no_voice, gpt_mode="codex",
                     chat_pool=ChatSessionPool(gpt_mode="codex", worker_factory=Writer))
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(.025)
            run = subprocess.run(["node", str(HERE / "test_live_browser.js"), browser, str(tmp_path / "chrome"), url],
                                 capture_output=True, text=True, timeout=120)
            assert run.returncode == 0, run.stderr
            assert ears.proc is None, "the helper is still running after closing"
        finally:
            server.should_exit = True
            thread.join(10)
            ears.close()
