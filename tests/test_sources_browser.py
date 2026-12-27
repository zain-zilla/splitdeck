"""The Sources tab in a real Chrome: paste, search, ask, undo. A made-up vault and a fake AI."""
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.chat_sessions import ChatSessionPool
from app.db import Database
from app.main import create_app
from tests.test_share_files import Runner, Worker
from tests.test_sources import PICKS


def test_sources_browser(tmp_path):
    chrome = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or next(
        (p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                     r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe") if Path(p).exists()), None)
    if not chrome or not shutil.which("node"):
        pytest.skip("Needs Chrome and Node")
    Worker.seen, Runner.calls = [], 0
    shelf = tmp_path / "vault" / "04 Sources"
    shelf.mkdir(parents=True)
    (shelf / "inspiration-picks.md").write_text(PICKS, encoding="utf-8")
    (shelf / "video-loops.md").write_text("---\nadded: 2026-12-01\n---\n# Live loops\n\n- Start with the kick.\n\n<img src=x onerror=\"window.bad=1\">\n", encoding="utf-8")
    (shelf / "article-long.md").write_text("# A-very-long-name-" + "without-a-break-" * 12 + "\n\nText\n", encoding="utf-8")
    db = Database(tmp_path / "demo.db")
    db.create_project("Studio", str(tmp_path), [], "Music")
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=Worker, enable_reaper_thread=False)
    app = create_app(db=db, runner=Runner(), gpt_mode="codex", chat_pool=pool, env_path=tmp_path / "unused",
                     voice_opener=pytest.fail, code_room_config={"vault_root": str(tmp_path / "vault")})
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
            result = subprocess.run(["node", str(Path(__file__).with_suffix(".js")), chrome, str(tmp_path / "chrome"), url],
                                    timeout=100, capture_output=True, text=True, encoding="utf-8")
            assert result.returncode == 0, result.stderr
        finally:
            server.should_exit = True
            thread.join(10)
            pool.close_all()
    (agent, prompt, files), = Worker.seen
    assert agent == "claude" and "Why is this good?" in prompt and "Ann Lee" in prompt and [f["kind"] for f in files] == ["picture"]
    assert "**What I like about it:** The glow" in (shelf / "inspiration-picks.md").read_text(encoding="utf-8")
    assert (tmp_path / "vault" / "_to_delete" / "inspiration-a-thought-about-loops.md").is_file()
