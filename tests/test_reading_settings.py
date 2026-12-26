from __future__ import annotations

import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import pytest
import uvicorn

from app.db import Database
from app.main import create_app
from app.runners import RunResult
from app.usage import UsageProvider


class StubUsage(UsageProvider):
    def get_gemini_limits(self):
        return {"available": True, "windows": [{"label": "5-hour", "status": "ok", "percent_left": 90, "display": "90% left"}], "note": ""}

    def get_gpt_limits(self):
        return {"available": True, "windows": [{"label": "5-hour", "status": "ok", "percent_left": 81, "display": "81% left"}], "note": ""}


class ReadingStubRunner:
    def run(self, *, agent: str, prompt: str, model: str, work_dir: str, allow_edits: bool, session_id: str = "", extra_dirs=None, effort: str = "") -> RunResult:
        return RunResult(
            ok=True,
            text="Keep line 12 clean. Add the missing bracket and run the suite again. Hit Approve when ready.",
            model=model,
            strength=effort,
        )


def test_lexend_font_and_license_installed_locally() -> None:
    root = Path(__file__).resolve().parent.parent
    assert (root / "static" / "look" / "lexend.woff2").is_file()
    assert (root / "static" / "look" / "lexend-LICENSE.txt").is_file()
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    assert "/static/look/lexend.woff2" in html
    assert "fonts.googleapis.com" not in html


def test_reading_settings_browser_all_six_sizes(tmp_path: Path) -> None:
    browser = next(
        (
            p
            for p in [
                shutil.which("google-chrome"),
                shutil.which("chromium"),
                "C:/Program Files/Google/Chrome/Application/chrome.exe",
                "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
            ]
            if p and Path(p).exists()
        ),
        None,
    )
    if not browser or not shutil.which("node"):
        pytest.skip("Browser tests require Chrome/Edge and Node")

    db = Database(tmp_path / "reading.db")
    folder = tmp_path / "ReadingProj"
    folder.mkdir()
    proj = db.create_project("Reading Lab", str(folder), [], "Test comfortable reading layouts")
    pid = proj["id"]

    long_answer = (
        "Here is a thorough breakdown of the audio loop engine so we can check long reading text at A++ size. "
        "First, every pad triggers its sample cleanly at zero latency with no clicks or pops between loops. "
        "Second, version 0.4 keeps the monthly cost around $29.90 and reads app.js without breaking sentences. "
        "Third, verify that bigger text never gets cut off, never hides under a picture, and scrolls smoothly on every screen size. "
        "Fourth, keep every button at least 44 pixels tall and preserve crisp contrast on Cream, Soft gray, and Dark paper."
    )
    db.add_message(pid, "zilla", "Review the long layout and reading comfort details.", kind="chat")
    db.add_message(pid, "claude", long_answer, kind="chat", model="claude-sonnet-4-5", strength="medium")
    db.add_message(pid, "gemini", "Agreed: Lexend and Atkinson both stay crisp at A++ with wide spacing. " + long_answer[:220], kind="chat", model="gemini-4-neon", strength="low")
    db.add_message(pid, "gpt", "Short lines at 45 letters make scanning effortless. " + long_answer[:240], kind="chat", model="gpt-6.3", strength="low")
    db.add_message(
        pid,
        "claude",
        "We all agree the layout scales cleanly from phone to desktop. Check the approval below when you are ready to proceed.",
        kind="speaker_summary",
        model="claude-haiku-4-5",
        strength="low",
    )
    db.create_approval(pid, "build_plan", "Approve updating the reading panel layout across all sizes", target_path="static/comic.css")

    app = create_app(
        db=db,
        runner=ReadingStubRunner(),
        gpt_mode="codex",
        usage_provider=StubUsage(),
        env_path=tmp_path / ".env",
        voice_opener=lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tests must never call ElevenLabs")),
    )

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
                time.sleep(0.025)
            assert server.started
            cmd = ["node", str(Path(__file__).with_suffix(".js")), browser, str(tmp_path / "chrome"), url]
            shot_dir = os.environ.get("SPLITDECK_READING_SHOT_DIR", "").strip()
            if shot_dir:
                cmd.append(shot_dir)
            subprocess.run(cmd, check=True, timeout=160)
        finally:
            server.should_exit = True
            thread.join(5)
