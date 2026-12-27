"""End-to-end cards on an ephemeral loopback port. No provider or speech calls."""
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from app.runners import RunResult


class Writer:
    def __init__(self):
        self.calls = []

    def run(self, agent, prompt, **kw):
        self.calls.append((agent, prompt))
        answer = 'The menu is ready for a check.\n[[JOB]]{"to":"gpt","title":"Check the menu",' \
                 '"text":"Check that the dinner menu includes a vegetarian option.","strength":"medium"}[[/JOB]]'
        return RunResult(True, answer if agent == "claude" else "The pumpkin soup is vegetarian.", "stub")


class Usage:
    def get_gpt_limits(self):
        return {"windows":[{"label":w,"percent_left":12,"status":"ok"} for w in ("weekly","5-hour")]}

    def get_gemini_limits(self):
        return {"windows":[{"label":w,"percent_left":78,"status":"ok"} for w in ("weekly","5-hour")]}


def test_pass_browser(tmp_path):
    chrome = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or next(
        (p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                     r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe") if Path(p).exists()), None)
    if not chrome or not shutil.which("node"):
        pytest.skip("Needs Chrome and Node")
    db = Database(tmp_path / "demo.db")
    db.create_project("Kitchen", str(tmp_path), [], "Menu")
    db.create_project("Studio", str(tmp_path), [], "Music")
    db.create_project("All", str(tmp_path), [], "Team")
    db.add_message(3, "zilla", "What would you change?", "chat")
    for agent, answer in zip(("claude","gemini","gpt"), ("Add a salad.", "More soup.", "Check the spice.")):
        db.add_message(3, agent, answer, "chat")
    writer = Writer()
    app = create_app(db=db, runner=writer, usage_provider=Usage(), env_path=tmp_path / "unused",
                     voice_opener=pytest.fail)
    with TestClient(app) as c:
        assert c.post("/api/projects/1/chat", json=dict(target="claude", text="Give this to GPT")).is_success
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(300):
                if server.started:
                    break
                time.sleep(.025)
            script = Path(__file__).with_suffix(".js")
            result = subprocess.run(["node", str(script), chrome, str(tmp_path / "chrome"), url],
                                    timeout=145, capture_output=True, text=True, encoding="utf-8")
            assert result.returncode == 0, result.stderr
            assert writer.calls[1:] == [("gpt", "Check only the soup.")]
        finally:
            server.should_exit = True
            thread.join(10)
