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


class SettingsStubUsage(UsageProvider):
    def __init__(self) -> None:
        self.calls = 0

    def get_gemini_limits(self) -> dict[str, Any]:
        self.calls += 1
        return {
            "available": True,
            "windows": [{"label": "5-hour", "status": "ok", "percent_left": 64, "display": "64% left"}],
            "note": "",
        }

    def get_gpt_limits(self) -> dict[str, Any]:
        return {
            "available": False,
            "windows": [],
            "note": "",
        }


class SettingsStubRunner:
    def run(
        self,
        *,
        agent: str,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool,
        session_id: str = "",
        extra_dirs: Any = None,
        effort: str = "",
    ) -> RunResult:
        raise AssertionError("Settings tests must never invoke real AI runners")


def _find_browser() -> str | None:
    return next(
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


def _start_test_server(app: Any) -> tuple[uvicorn.Server, threading.Thread, str]:
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    assert port != 8765
    url = f"http://127.0.0.1:{port}"
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    for _ in range(200):
        if server.started:
            break
        time.sleep(0.025)
    assert server.started
    return server, thread, url


def test_settings_assets_and_index_only_two_lines() -> None:
    root = Path(__file__).resolve().parent.parent
    assert (root / "static" / "settings.js").is_file()
    assert (root / "static" / "settings.css").is_file()
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    assert '<link rel="stylesheet" href="/static/settings.css" />' in html
    assert '<script src="/static/settings.js"></script>' in html
    assert html.index("/static/app.js") < html.index("/static/settings.js")


def test_settings_pure_helpers_unit() -> None:
    if not shutil.which("node"):
        pytest.skip("Node required for JS unit test")
    root = Path(__file__).resolve().parent.parent
    script = """
    const assert = require("node:assert/strict");
    const S = require("./static/settings.js");
    assert.equal(S.SECTIONS.length, 8);
    assert.equal(S.STORAGE_SECTION, "splitdeck.settings.section");
    assert.equal(S.computePercentLeft({ windows: [{ status: "ok", percent_left: 51 }, { status: "ok", percent_left: 28 }] }), 28);
    assert.equal(S.computePercentLeft({ windows: [{ status: "not available", percent_left: null }] }), null);
    assert.equal(S.computePercentLeft(null), null);
    assert.equal(S.detectAiLoginWarning("claude", {}, { messages: [{ sender: "claude", kind: "error", content: "Please sign in to Claude." }] }), "Log in again");
    assert.equal(S.detectAiLoginWarning("claude", {}, { messages: [{ sender: "claude", kind: "error", content: "Please sign in to Claude." }, { sender: "claude", kind: "chat", content: "All good now." }] }), "");
    assert.equal(S.detectAiLoginWarning("gemini", { providers: { gemini: { note: "" } } }, { messages: [] }), "");
    assert.equal(S.detectAiLoginWarning("gpt", { providers: { gpt: { needs_login: true } } }, { messages: [] }), "Log in again");
    assert.equal(S.mapCodeFontToKey("15"), "small");
    assert.equal(S.mapCodeFontToKey("17"), "normal");
    assert.equal(S.mapCodeFontToKey("21"), "big");
    """
    subprocess.run(["node", "-e", script], cwd=str(root), check=True, timeout=30)


def test_settings_sections_and_one_truth_browser(tmp_path: Path) -> None:
    browser = _find_browser()
    if not browser or not shutil.which("node"):
        pytest.skip("Browser tests require Chrome/Edge and Node")

    db = Database(tmp_path / "settings.db")
    proj_dir = tmp_path / "SettingsProj"
    proj_dir.mkdir()
    proj = db.create_project("Settings Test", str(proj_dir), [], "Test settings page one-truth")
    pid = proj["id"]
    db.add_message(pid, "zilla", "Hello team", kind="chat")
    db.add_message(pid, "claude", "Please sign in to Claude.", kind="error", model="claude-sonnet-4-5")
    db.add_message(pid, "gemini", "Ready to help.", kind="chat", model="gemini-4-neon", strength="low")

    practice_dir = tmp_path / "practice_a"
    practice_dir.mkdir()
    (practice_dir / "hello.py").write_text("print('hi')\n", encoding="utf-8")

    alt_dir = tmp_path / "practice_b"
    alt_dir.mkdir()
    (alt_dir / "second.py").write_text("print('two')\n", encoding="utf-8")

    vault_dir = tmp_path / "vault"
    (vault_dir / "02 Projects").mkdir(parents=True)
    note_file = vault_dir / "02 Projects" / "Tiny Agent.md"
    note_file.write_text("# Tiny Agent\n\n## Steps\n- [ ] Step one\n", encoding="utf-8")

    env_file = tmp_path / ".env"
    env_file.write_text("ELEVENLABS_API_KEY=sk_test_never_reveal_123456789\n", encoding="utf-8")

    usage = SettingsStubUsage()
    app = create_app(
        db=db,
        runner=SettingsStubRunner(),
        gpt_mode="codex",
        usage_provider=usage,
        env_path=env_file,
        voice_opener=lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tests must never call ElevenLabs")),
        code_room_config={
            "vault_root": str(vault_dir),
            "default_note": str(note_file),
            "default_folder": str(practice_dir),
        },
    )

    server, thread, url = _start_test_server(app)
    try:
        cmd = [
            "node",
            str(Path(__file__).with_suffix(".js")),
            browser,
            str(tmp_path / "chrome_full"),
            url,
            "full",
            str(alt_dir),
        ]
        shot_dir = os.environ.get("SPLITDECK_SETTINGS_SHOT_DIR", "").strip()
        if shot_dir:
            cmd.append(shot_dir)
        subprocess.run(cmd, check=True, timeout=160)
        assert "unsaved edit preserved" in (practice_dir / "hello.py").read_text(encoding="utf-8")
    finally:
        server.should_exit = True
        thread.join(5)


def test_settings_without_open_project_and_missing_voice_key(tmp_path: Path) -> None:
    browser = _find_browser()
    if not browser or not shutil.which("node"):
        pytest.skip("Browser tests require Chrome/Edge and Node")

    db = Database(tmp_path / "empty.db")
    usage = SettingsStubUsage()
    app = create_app(
        db=db,
        runner=SettingsStubRunner(),
        gpt_mode="codex",
        usage_provider=usage,
        env_path=tmp_path / ".env",
        voice_opener=lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tests must never call ElevenLabs")),
    )

    server, thread, url = _start_test_server(app)
    try:
        cmd = [
            "node",
            str(Path(__file__).with_suffix(".js")),
            browser,
            str(tmp_path / "chrome_empty"),
            url,
            "no_project",
        ]
        subprocess.run(cmd, check=True, timeout=120)
    finally:
        server.should_exit = True
        thread.join(5)
