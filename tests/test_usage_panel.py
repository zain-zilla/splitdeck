from __future__ import annotations

import io
import json
import time
from pathlib import Path
from unittest.mock import MagicMock, patch
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, ClaudeAdapter
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner
from app.usage import (
    CLAUDE_NO_EXTRA_CREDITS_NOTE,
    format_quota_window,
    parse_agy_usage,
    parse_claude_rate_limit_event,
    parse_codex_rate_limits,
    read_codex_rate_limits_stdio,
)


class FakeStdioProcess:
    """Fake Popen simulating `codex app-server` over stdio (never starts a real process)."""

    def __init__(self, responses: dict[int, dict], *, hang: bool = False) -> None:
        self.responses = responses
        self.hang = hang
        self.received: list[dict] = []
        self.terminated = False
        self.killed = False
        self.stdin_closed = False
        self._out_lines: list[str] = []
        self._out_idx = 0
        self.stdin = self
        self.stdout = self

    def write(self, data: str) -> int:
        for line in data.splitlines():
            if not line.strip():
                continue
            msg = json.loads(line)
            self.received.append(msg)
            req_id = msg.get("id")
            if req_id in self.responses and not self.hang:
                self._out_lines.append(json.dumps(self.responses[req_id]) + "\n")
        return len(data)

    def flush(self) -> None:
        pass

    def close(self) -> None:
        self.stdin_closed = True

    def __iter__(self):
        return self

    def __next__(self) -> str:
        if self.hang:
            time.sleep(0.5)
            raise StopIteration
        deadline = time.time() + 1.0
        while self._out_idx >= len(self._out_lines):
            if self.terminated or time.time() > deadline:
                raise StopIteration
            time.sleep(0.01)
        line = self._out_lines[self._out_idx]
        self._out_idx += 1
        return line

    def terminate(self) -> None:
        self.terminated = True

    def wait(self, timeout=None) -> int:
        return 0

    def kill(self) -> None:
        self.killed = True


def test_window_rules_100_percent_no_reset_missing_and_expired():
    now = 1_800_000_000.0
    future = now + 3600
    past = now - 60

    # 1. 100% left with NO reset time -> "100% left" with NO reset time (NOT "not available"!)
    w_full = format_quota_window("5-hour", 100, None, now_epoch=now)
    assert w_full["status"] == "ok"
    assert w_full["percent_left"] == 100
    assert w_full["display"] == "100% left"
    assert w_full["reset_at_local"] is None

    # 2. Normal active window -> percent left + local reset time
    w_ok = format_quota_window("5-hour", 82, future, now_epoch=now)
    assert w_ok["status"] == "ok"
    assert w_ok["percent_left"] == 82
    assert w_ok["display"] == "82% left"
    assert w_ok["reset_at_local"] is not None

    # 3. Missing remaining amount -> "not available"
    w_missing = format_quota_window("weekly", None, future, now_epoch=now)
    assert w_missing["status"] == "not available"
    assert w_missing["display"] == "not available"

    # 4. Reset time already passed -> "not available"
    w_expired = format_quota_window("5-hour", 50, past, now_epoch=now)
    assert w_expired["status"] == "not available"
    assert w_expired["display"] == "not available"


def test_codex_app_server_stdio_handshake_parses_limits_and_closes_process():
    now = 1_800_000_000.0
    fake_proc = FakeStdioProcess(
        {
            1: {"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "codex"}}},
            2: {
                "jsonrpc": "2.0",
                "id": 2,
                "result": {
                    "rateLimits": {
                        "limitId": "codex",
                        "primary": {"usedPercent": 10, "windowDurationMins": 300, "resetsAt": int(now + 7200)},
                        "secondary": {"usedPercent": 2, "windowDurationMins": 10080, "resetsAt": int(now + 300000)},
                        "planType": "plus",
                    }
                },
            },
        }
    )

    with patch("app.usage.shutil.which", return_value="C:\\bin\\codex.cmd"), patch(
        "app.usage.subprocess.Popen", return_value=fake_proc
    ) as mock_popen:
        parsed = read_codex_rate_limits_stdio(timeout_sec=3.0, now_epoch=now)

    # Verified handshake order: initialize -> initialized -> account/rateLimits/read
    methods = [m.get("method") for m in fake_proc.received]
    assert methods == ["initialize", "initialized", "account/rateLimits/read"]
    # Process always closed and no API key passed in env
    assert fake_proc.terminated is True
    assert fake_proc.stdin_closed is True
    assert "OPENAI_API_KEY" not in mock_popen.call_args[1]["env"]

    assert parsed["available"] is True
    assert len(parsed["windows"]) == 2
    assert parsed["windows"][0]["label"] == "5-hour"
    assert parsed["windows"][0]["percent_left"] == 90
    assert parsed["windows"][0]["reset_at_local"] is not None
    assert parsed["windows"][1]["label"] == "weekly"
    assert parsed["windows"][1]["percent_left"] == 98


def test_codex_rate_limits_missing_or_expired_becomes_not_available():
    now = 1_800_000_000.0
    parsed = parse_codex_rate_limits(
        {
            "rateLimits": {
                "primary": {"usedPercent": 15, "windowDurationMins": 300, "resetsAt": int(now - 10)},
                "secondary": {"usedPercent": 0, "windowDurationMins": 10080},
            }
        },
        now_epoch=now,
    )
    assert parsed["windows"][0]["display"] == "not available"
    assert parsed["windows"][1]["display"] == "100% left"
    assert parsed["windows"][1]["reset_at_local"] is None


def test_agy_usage_parser_handles_real_schema_and_100_percent_no_reset():
    now = 1_798_200_000.0  # 2026-12-25
    payload = {
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.9422, "reset_time": "2026-12-29T15:36:06Z"},
                            {"name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 1.0},
                        ],
                    }
                ]
            },
        },
    }
    parsed = parse_agy_usage(payload, now_epoch=now)
    assert parsed["available"] is True
    by_label = {w["label"]: w for w in parsed["windows"]}
    assert by_label["weekly"]["percent_left"] == 94
    assert by_label["weekly"]["reset_at_local"] is not None
    assert by_label["5-hour"]["display"] == "100% left"
    assert by_label["5-hour"]["reset_at_local"] is None


def test_claude_stream_json_captures_rate_limit_event_out_of_credits_and_keeps_json_fallback(tmp_path: Path):
    now = 1_798_200_000.0
    stream_out = "\n".join(
        [
            json.dumps({"type": "system", "subtype": "init"}),
            json.dumps(
                {
                    "type": "rate_limit_event",
                    "written_at": "2026-12-25T13:50:37.115Z",
                    "rate_limit_info": {
                        "status": "allowed",
                        "overageDisabledReason": "out_of_credits",
                        "unifiedWindows": {
                            "five_hour": {"utilization": 0.09, "resetsAt": int(now + 7200), "status": "allowed"},
                            "seven_day": {"utilization": 0.32, "resetsAt": int(now + 200000), "status": "allowed"},
                        },
                    },
                }
            ),
            json.dumps(
                {
                    "type": "result",
                    "result": "Claude answer ok",
                    "session_id": "c-stream-1",
                    "usage": {"input_tokens": 100, "cache_read_input_tokens": 300, "output_tokens": 40},
                }
            ),
        ]
    )
    fake_proc = MagicMock(returncode=0, stdout=stream_out, stderr="")
    with patch("app.adapters.shutil.which", return_value="claude"), patch("app.adapters.subprocess.run", return_value=fake_proc) as mock_run:
        res = ClaudeAdapter().send("Hello", "chat", "read-only", model="haiku", work_dir=str(tmp_path))

    cmd = mock_run.call_args[0][0]
    assert "--output-format" in cmd and "stream-json" in cmd and "--verbose" in cmd
    assert res.ok is True
    assert res.text == "Claude answer ok"
    assert res.session_id == "c-stream-1"
    assert res.usage["cache_read_tokens"] == 300
    assert res.rate_limit_info is not None

    parsed = parse_claude_rate_limit_event(res.rate_limit_info, now_epoch=now)
    assert parsed["available"] is True
    assert parsed["as_of_local"] is not None
    assert parsed["note"] == CLAUDE_NO_EXTRA_CREDITS_NOTE
    by_label = {w["label"]: w for w in parsed["windows"]}
    assert by_label["5-hour"]["percent_left"] == 91
    assert by_label["weekly"]["percent_left"] == 68

    # Single-JSON fallback still works!
    single_json = json.dumps({"result": "Fallback ok", "session_id": "c-legacy", "usage": {"input_tokens": 10, "output_tokens": 5}})
    fake_proc2 = MagicMock(returncode=0, stdout=single_json, stderr="")
    with patch("app.adapters.shutil.which", return_value="claude"), patch("app.adapters.subprocess.run", return_value=fake_proc2):
        res2 = ClaudeAdapter().send("Hi", "chat", "read-only", model="haiku", work_dir=str(tmp_path))
    assert res2.ok is True
    assert res2.text == "Fallback ok"
    assert res2.session_id == "c-legacy"


def test_api_usage_endpoint_combines_live_limits_passive_claude_and_today_splitdeck_turns(tmp_path: Path):
    now = time.time()
    db = Database(tmp_path / "usage.db")
    pid = db.create_project("Usage Demo", str(tmp_path / "u"), [], "Brief")["id"]
    db.log_turn(pid, "claude", "sonnet", "plan", 100, 100, input_tokens=200, cache_read_tokens=500, output_tokens=80)
    db.log_turn(pid, "gemini", "gemini-default", "build", 100, 100, input_tokens=0, cache_read_tokens=0, output_tokens=0)
    db.log_turn(pid, "gpt", "FAKE GPT", "chat", 50, 50, input_tokens=99, cache_read_tokens=0, output_tokens=10)
    db.save_provider_limit(
        "claude",
        {
            "written_at": "2026-12-25T13:50:37.115Z",
            "rate_limit_info": {
                "overageDisabledReason": "out_of_credits",
                "unifiedWindows": {
                    "five_hour": {"utilization": 0.10, "resetsAt": int(now + 3600)},
                    "seven_day": {"utilization": 0.25, "resetsAt": int(now + 86400)},
                },
            },
        },
    )

    class FakeUsageProvider:
        def get_gemini_limits(self):
            return {
                "available": True,
                "windows": [
                    format_quota_window("5-hour", 82, now + 1800, now_epoch=now),
                    format_quota_window("weekly", 94, now + 300000, now_epoch=now),
                ],
                "source": "agy usage --json",
            }

        def get_gpt_limits(self):
            return {
                "available": True,
                "windows": [
                    format_quota_window("5-hour", 90, now + 3600, now_epoch=now),
                    format_quota_window("weekly", 98, now + 400000, now_epoch=now),
                ],
                "source": "codex app-server",
            }

    client = TestClient(create_app(db=db, usage_provider=FakeUsageProvider(), gpt_mode="fake"))
    r = client.get("/api/usage")
    assert r.status_code == 200
    data = r.json()

    # Claude passive limits + out_of_credits note + today's turns/tokens
    c = data["providers"]["claude"]
    assert c["available"] is True
    assert c["note"] == CLAUDE_NO_EXTRA_CREDITS_NOTE
    assert c["as_of_local"] is not None
    assert c["today"]["turns"] == 1
    assert c["today"]["input_tokens"] == 200
    assert c["today"]["tokens_reported"] is True

    # Gemini live limits + today's turns (tokens not reported by text CLI)
    g = data["providers"]["gemini"]
    assert g["available"] is True
    assert g["today"]["turns"] == 1
    assert g["today"]["tokens_reported"] is False

    # GPT live limits + FakeGPT turns kept separate from real GPT turns
    gpt = data["providers"]["gpt"]
    assert gpt["available"] is True
    assert gpt["today"]["turns"] == 0
    assert gpt["today"]["fake_turns"] == 1


def test_windows_codex_cmd_refresh_reaps_only_its_tree(tmp_path, monkeypatch):
    import os
    import shutil
    import subprocess
    import pytest

    if os.name != "nt" or not shutil.which("node"):
        pytest.skip("Requires Windows and Node")
    import _winapi

    # A real cmd -> node -> node tree. Both helpers outlive stdin, but self-expire
    # even on regression, so a failed test cannot leave permanent orphans.
    wrapper = tmp_path / "codex.cmd"
    wrapper.write_text('@echo off\nnode "%~dp0server.js"\n')
    (tmp_path / "server.js").write_text("""
const child = require("child_process").spawn(process.execPath,
    ["-e", "setTimeout(()=>process.exit(),8000)"], {stdio:"ignore"});
require("fs").appendFileSync(__dirname + "/pids", process.pid + " " + child.pid + "\\n");
require("readline").createInterface({input:process.stdin}).on("line", line => {
    const {id} = JSON.parse(line);
    if (id) console.log(JSON.stringify({id, result:{rateLimits:{}}}));
});
setTimeout(()=>process.exit(),8000);
""")
    monkeypatch.setattr("app.usage.shutil.which", lambda name: str(wrapper) if name == "codex" else None)

    def alive(pid):
        try:
            handle = _winapi.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        except OSError as exc:
            if exc.winerror == 87:  # already gone
                return False
            raise
        try:
            return _winapi.WaitForSingleObject(handle, 200) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)

    unrelated = subprocess.Popen(["node", "-e", "setTimeout(()=>{},30000)"])
    try:
        leaks = []
        for _ in range(3):
            read_codex_rate_limits_stdio(timeout_sec=3)
            pids = (tmp_path / "pids").read_text().splitlines()[-1].split()
            leaks.extend(int(pid) for pid in pids if alive(int(pid)))
            assert unrelated.poll() is None
        assert len((tmp_path / "pids").read_text().splitlines()) == 3
        assert not leaks
    finally:
        unrelated.terminate()
        unrelated.wait(timeout=3)


def test_codex_json_failure_beats_warning_and_wraps_details(tmp_path):
    from app.adapters import CodexAdapter
    from app.usage import chat_failure

    event = {"type": "turn.failed", "error": {"message": "Usage limit reached. Try again at 10:49."}}
    proc = MagicMock(returncode=1, stderr="WARNING: " + "approval " * 80, stdout=json.dumps(event))
    with patch("app.adapters.shutil.which", return_value="codex"), patch("app.adapters.subprocess.run", return_value=proc):
        result = CodexAdapter().send("News?", "chat", "read-only", work_dir=str(tmp_path))
    assert "WARNING" not in result.error
    assert chat_failure("gpt", result.error) == "GPT is out of usage. Back at 10:49."
    assert chat_failure("gpt", "usage limit") == "GPT is out of usage."
    assert "connection" in chat_failure("gpt", "network failure")
    assert "sign in" in chat_failure("gpt", "login required")
    db = Database(tmp_path / "errors.db")
    pid = db.create_project("Limit", str(tmp_path), [], "Chat")["id"]
    db.add_message(pid, "system", "GPT did not answer (chat): " + result.error, kind="error")
    msg = TestClient(create_app(db=db)).get(f"/api/projects/{pid}").json()["messages"][-1]
    assert msg["content"] == "GPT is out of usage. Back at 10:49."
    assert "codex exit" in msg["details"]
