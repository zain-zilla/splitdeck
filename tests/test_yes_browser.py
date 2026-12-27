"""Real muted browser, fresh profile, private port and fake services."""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import threading
import time

import pytest
import uvicorn
from app.db import Database
from app.main import create_app
from app import ok_window


class Offline:
    def get_gemini_limits(self):
        return {"available":False}
    get_gpt_limits = get_gemini_limits


def test_yes_browser(tmp_path, monkeypatch):
    chrome = next((p for p in [shutil.which("chromium"), shutil.which("google-chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"] if p and Path(p).exists()),None)
    if not chrome or not shutil.which("node"):
        pytest.skip("Needs Chrome or Edge and Node")
    monkeypatch.setattr(ok_window, "status", lambda *args: dict(open=True, waiting=2, serial=2))
    db = Database(tmp_path / "demo.db")
    (tmp_path / ".git").mkdir()
    db.create_project("Music studio", str(tmp_path), [], "Preview")
    db.add_message(1,"zilla","How do I test the mix?", "chat")
    db.add_message(1,"gpt","Try a quiet section and the loudest chorus.", "chat")
    app = create_app(db=db, runner=object(), usage_provider=Offline(), env_path=tmp_path / "unused",
                     voice_opener=lambda *a: pytest.fail("Offline"))
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        thread = threading.Thread(target=server.run,kwargs={"sockets":[sock]},daemon=True)
        thread.start()
        try:
            for _ in range(300):
                if server.started:
                    break
                time.sleep(.03)
            url = f"http://127.0.0.1:{sock.getsockname()[1]}"
            script = Path(__file__).with_suffix(".js")
            result = subprocess.run(["node", str(script),chrome,str(tmp_path / "profile"),url],
                                    timeout=115,capture_output=True,text=True,encoding="utf8")
            assert not result.returncode, result.stderr
        finally:
            server.should_exit=True
            thread.join(10)
