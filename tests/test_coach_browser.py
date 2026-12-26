from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
import uvicorn

from app.adapters import work_cancel
from app.db import Database
from app.main import create_app
from app.runners import RunResult
from app.usage import UsageProvider


class StubUsage(UsageProvider):
    def get_gemini_limits(self):
        return {"available": True, "windows": [{"label": "5-hour", "status": "ok", "percent_left": 88, "display": "88% left"}], "note": ""}

    def get_gpt_limits(self):
        return {"available": True, "windows": [{"label": "5-hour", "status": "ok", "percent_left": 74, "display": "74% left"}], "note": ""}


class FakeMp3Response:
    def __init__(self, data: bytes) -> None:
        self._chunks = [data]

    def read(self, _size: int = -1) -> bytes:
        return self._chunks.pop(0) if self._chunks else b""

    def close(self) -> None:
        pass


def _silent_mp3_bytes() -> bytes:
    frame = bytes([0xFF, 0xFB, 0x90, 0x64]) + bytes(413)
    return frame * 80


class CoachBrowserRunner:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.mode = "normal"  # "normal" | "fail" | "slow"
        self.slow_started = threading.Event()
        self.slow_release = threading.Event()

    def run(
        self,
        *,
        agent: str,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool,
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        effort: str = "",
    ) -> RunResult:
        self.calls.append({"agent": agent, "model": model, "effort": effort, "prompt": prompt})
        if self.mode == "fail":
            return RunResult(ok=False, text="", model=model, strength=effort, error="Coach service temporarily offline")
        if self.mode == "slow":
            self.slow_started.set()
            ev = work_cancel.get()
            for _ in range(100):
                if (ev and ev.is_set()) or self.slow_release.is_set():
                    break
                time.sleep(0.05)
            return RunResult(ok=True, text="Slow coach text.", model=model, strength=effort)

        if "SIMPLER PASS" in prompt:
            return RunResult(
                ok=True,
                text="Think of it like one pad muted in your loop. Line 12 is missing a closing bracket, and it is still NOT SAFE. Add that bracket on line 12.",
                model=model,
                strength=effort,
            )
        if "Where was I?" in prompt:
            return RunResult(
                ok=True,
                text="Okay, you wandered off. Happens to the best of us.\nClaude reviewed the build and one approval is waiting.\nCheck the build approval button next.",
                model=model,
                strength=effort,
            )
        return RunResult(
            ok=True,
            text="The computer is upset about one missing bracket on line 12, so the build is still NOT SAFE. Costs stay at $42. Let us give line 12 its bracket.",
            model=model,
            strength=effort,
        )


def test_coach_voice_browser_end_to_end(tmp_path: Path) -> None:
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

    db = Database(tmp_path / "coach.db")
    folder = tmp_path / "LooperLab"
    folder.mkdir()
    proj = db.create_project("Looper Lab", str(folder), [], "Build a 4-pad looper")
    pid = proj["id"]

    # Seed one complete @all round (recent timestamps initially)
    db.add_message(pid, "zilla", "Check line 12 in my looper build.", kind="chat")
    claude_msg = db.add_message(
        pid,
        "claude",
        "Line 12 is missing a closing bracket, and estimated run cost is $42. Fix line 12 before merging.\nNOT SAFE",
        kind="review_build",
        model="claude-sonnet-4-5",
        strength="medium",
    )
    db.add_message(pid, "gemini", "Agreed: syntax error on line 12 blocks the build.", kind="chat", model="gemini-4-neon", strength="low")
    db.add_message(pid, "gpt", "Add the missing bracket on line 12 and re-run tests.", kind="chat", model="gpt-6.3", strength="low")
    db.add_message(
        pid,
        "claude",
        "All three flagged a missing bracket on line 12. Build is NOT SAFE yet. Fix line 12 next.",
        kind="speaker_summary",
        model="claude-haiku-4-5",
        strength="low",
    )
    db.create_approval(pid, "build_plan", "Approve applying the line 12 fix", target_path="looper.js")

    env_file = tmp_path / ".env"
    env_file.write_text(
        "ELEVENLABS_API_KEY=sk_fake_browser_key_123456\n"
        "ELEVENLABS_VOICE_ID=my_personal_voice_777\n",
        encoding="utf-8",
    )

    mp3 = _silent_mp3_bytes()
    el_calls: list[dict[str, Any]] = []

    def fake_voice_opener(req, timeout=25.0):
        payload = json.loads(req.data.decode("utf-8"))
        el_calls.append({"url": req.full_url, "body": payload})
        return FakeMp3Response(mp3)

    runner = CoachBrowserRunner()
    app = create_app(
        db=db,
        runner=runner,
        gpt_mode="codex",
        usage_provider=StubUsage(),
        env_path=env_file,
        voice_opener=fake_voice_opener,
    )

    @app.post("/_test/coach/mode/{mode}")
    def _set_mode(mode: str):
        runner.mode = mode
        runner.slow_started.clear()
        runner.slow_release.clear()
        return {"ok": True, "mode": mode}

    @app.get("/_test/coach/stats")
    def _get_stats():
        return {
            "ai_calls": len(runner.calls),
            "el_calls": len(el_calls),
            "el_urls": [c["url"] for c in el_calls],
            "el_texts": [c["body"]["text"] for c in el_calls],
            "claude_msg_id": claude_msg["id"],
        }

    @app.post("/_test/coach/age-last-message")
    def _age_last_message():
        old_ts = (datetime.now(timezone.utc) - timedelta(hours=4)).isoformat()
        with db.connect() as conn:
            conn.execute("UPDATE messages SET created_at = ? WHERE project_id = ?", (old_ts, pid))
        return {"ok": True, "created_at": old_ts}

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
            shot_dir = os.environ.get("SPLITDECK_COACH_SHOT_DIR", "").strip()
            if shot_dir:
                cmd.append(shot_dir)
            subprocess.run(cmd, check=True, timeout=150)
        finally:
            runner.slow_release.set()
            server.should_exit = True
            thread.join(5)
