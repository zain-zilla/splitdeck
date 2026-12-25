"""Run the UI in a separate Chromium profile against an isolated fake-AI server."""
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.adapters import AdapterRegistry
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner
from test_live_chat import ControlledAdapter


class NoUsage:
    def get_gemini_limits(self):
        return {"available": False}

    get_gpt_limits = get_gemini_limits


def test_browser_rounds(tmp_path):
    browser = next((p for p in [
        shutil.which("google-chrome"), shutil.which("chromium"),
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ] if p and Path(p).exists()), None)
    if not browser or not shutil.which("node"):
        pytest.skip("Browser tests require Chrome/Edge and Node")
    db = Database(tmp_path / "browser.db")
    for name in ("A", "B"):
        folder = tmp_path / name
        folder.mkdir()
        db.create_project(name, str(folder), [], "Test")
    adapters = {a: ControlledAdapter(a, delay_sec=0.05) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    app = create_app(db=db, runner=runner, usage_provider=NoUsage())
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
            assert server.started
            subprocess.run(["node", str(Path(__file__).with_suffix(".js")), browser,
                            str(tmp_path / "chrome"), url], check=True, timeout=90)
        finally:
            server.should_exit = True
            thread.join(5)
