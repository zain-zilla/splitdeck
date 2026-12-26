from __future__ import annotations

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


def test_top_logo_asset_and_shell_cache(tmp_path: Path):
    root = Path(__file__).resolve().parent.parent
    logo_file = root / "static" / "look" / "logo_top.webp"
    assert logo_file.is_file(), "static/look/logo_top.webp must exist"

    sw_text = (root / "static" / "sw.js").read_text(encoding="utf-8")
    assert "/static/look/logo_top.webp" in sw_text

    client = TestClient(create_app(db=Database(tmp_path / "logo.db"), env_path=tmp_path / ".env"))
    r = client.get("/static/look/logo_top.webp")
    assert r.status_code == 200
    assert r.content[:4] == b"RIFF" and r.content[8:12] == b"WEBP"


@pytest.mark.skipif(shutil.which("node") is None or _find_browser() is None, reason="Node or Chrome/Edge not installed")
def test_top_logo_real_browser(tmp_path: Path):
    browser = _find_browser()
    assert browser is not None

    db = Database(tmp_path / "logo_browser.db")
    proj_dir = tmp_path / "demo_proj"
    proj_dir.mkdir()
    p = db.create_project("Team Test", str(proj_dir), [], "Verify top logo and quiet questions visually")
    db.add_message(p["id"], "zilla", "Is the mix ready?", "chat")
    db.add_message(p["id"], "claude", "The vocals sound clear. Lower the room echo before exporting.", "chat")
    db.add_message(p["id"], "gemini", "The levels look clean and balanced across headphones.", "chat")
    db.add_message(p["id"], "gpt", "Turn the echo down to 10 first, then export.", "chat")
    db.add_message(
        p["id"],
        "claude",
        "We agree the room echo should come down before export. Approve the plan when ready.",
        "speaker_summary",
    )
    db.create_approval(p["id"], "plan", "Claude planned and GPT checked it. Click Approve to let Gemini edit files.")
    db.add_missing_card(p["id"], "claude", "Which folder should exports go into?")
    db.add_missing_card(p["id"], "gemini", "What BPM should the default loop use?")
    db.add_missing_card(p["id"], "gpt", "Which sample rate do you prefer?")

    app = create_app(
        db=db,
        gpt_mode="codex",
        env_path=tmp_path / ".env",
        voice_opener=lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tests must never call ElevenLabs")),
    )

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
            script = Path(__file__).parent / "test_top_logo.js"
            cmd = ["node", str(script), browser, str(tmp_path / "chrome_prof"), url]
            shot_dir = os.environ.get("SPLITDECK_LOGO_SHOT_DIR", "").strip()
            if shot_dir:
                cmd.append(shot_dir)
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
            if res.returncode != 0:
                pytest.fail(f"test_top_logo.js failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        finally:
            server.should_exit = True
            thread.join(timeout=5)
