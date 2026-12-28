from __future__ import annotations

import json
import subprocess
from pathlib import Path
from unittest.mock import MagicMock, patch

from app.adapters import (
    AdapterRegistry,
    AdapterResult,
    ClaudeAdapter,
    CodexAdapter,
    FakeGPTAdapter,
    GeminiAdapter,
    get_gpt_mode,
    parse_codex_jsonl,
    sanitized_subprocess_env,
)
from app.protocol import (
    SELF_CHECK_WARNING,
    check_role_warnings,
    evaluate_merge_gate,
    parse_chat_target,
    parse_verdict,
)


class SpyAdapter:
    def __init__(self, name: str, is_fake: bool = False) -> None:
        self.name = name
        self.is_fake = is_fake
        self.calls: list[dict] = []

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        self.calls.append({"prompt": prompt, "role": role, "mode": mode, "work_dir": work_dir})
        return AdapterResult(
            ok=True,
            text=f"{self.name} ok",
            usage={"input_tokens": 10, "cache_read_tokens": 0, "output_tokens": 5},
            model=model or self.name,
            is_fake=self.is_fake,
        )


def test_gpt_mode_defaults_to_fake(monkeypatch):
    monkeypatch.delenv("GPT_MODE", raising=False)
    assert get_gpt_mode() == "fake"
    reg = AdapterRegistry()
    assert reg.gpt_mode == "fake"
    assert isinstance(reg.get("gpt").inner, FakeGPTAdapter)
    assert reg.get("gpt").is_fake is True

    monkeypatch.setenv("GPT_MODE", "codex")
    assert get_gpt_mode() == "codex"
    reg2 = AdapterRegistry()
    assert isinstance(reg2.get("gpt").inner, CodexAdapter)
    assert reg2.get("gpt").is_fake is False


def test_fake_gpt_adapter_contract_and_label(tmp_path: Path):
    ad = FakeGPTAdapter()
    res = ad.send("PHASE: REVIEW BUILD\nClean file", "review_build", "read-only", work_dir=str(tmp_path))
    d = res.to_dict()
    assert d["ok"] is True
    assert d["is_fake"] is True
    assert "[FAKE GPT]" in d["text"]
    assert "SAFE TO MERGE" in d["text"]
    assert set(d["usage"].keys()) == {"input_tokens", "cache_read_tokens", "output_tokens"}

    bad = ad.send("PHASE: REVIEW BUILD\n<h1>Brew â€” Co</h1>", "review_build", "read-only", work_dir=str(tmp_path))
    assert "NOT SAFE" in bad.text
    assert "[FAKE GPT]" in bad.text


def test_codex_adapter_flags_sandbox_no_api_key_and_jsonl(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-never-be-passed-1234567890")
    jsonl = "\n".join(
        [
            json.dumps({"type": "thread.started", "thread_id": "thr_abc123"}),
            json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "REASONS: none\nSCORE: 9/10\nSAFE TO MERGE"}}),
            json.dumps({"type": "turn.completed", "usage": {"input_tokens": 120, "cached_input_tokens": 80, "output_tokens": 25}}),
        ]
    )
    fake_proc = MagicMock(returncode=0, stdout=jsonl, stderr="")

    with patch("app.adapters.shutil.which", return_value="C:\\bin\\codex.exe"), patch(
        "app.adapters.subprocess.run", return_value=fake_proc
    ) as mock_run:
        ad = CodexAdapter()
        res = ad.send("Review this build", "review_build", "read-only", work_dir=str(tmp_path))

    assert res.ok is True
    assert res.is_fake is False
    assert res.session_id == "thr_abc123"
    assert "SAFE TO MERGE" in res.text
    assert res.usage == {"input_tokens": 120, "cache_read_tokens": 80, "output_tokens": 25}

    cmd = mock_run.call_args[0][0]
    kwargs = mock_run.call_args[1]
    assert cmd[:6] == ["C:\\bin\\codex.exe", "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only"]
    assert cmd[-1] == "-"
    # Never pass API keys to Codex CLI — always ChatGPT login only
    assert "OPENAI_API_KEY" not in kwargs["env"]
    assert "CODEX_API_KEY" not in kwargs["env"]


def test_codex_adapter_not_logged_in_returns_gpt_not_connected(tmp_path: Path):
    fake_proc = MagicMock(returncode=1, stdout="", stderr="Error: Not logged in. Please run `codex login` to sign in with ChatGPT.")
    with patch("app.adapters.shutil.which", return_value="C:\\bin\\codex.exe"), patch(
        "app.adapters.subprocess.run", return_value=fake_proc
    ):
        res = CodexAdapter().send("Hello", "chat", "read-only", work_dir=str(tmp_path))
    assert res.ok is False
    assert "GPT not connected" in res.error

    with patch("app.adapters.shutil.which", return_value=None):
        res2 = CodexAdapter().send("Hello", "chat", "read-only", work_dir=str(tmp_path))
    assert res2.ok is False
    assert "GPT not connected" in res2.error


def test_claude_and_gemini_adapters_strip_api_keys(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-should-be-stripped-1234567890")
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaShouldBeStripped12345678901234")
    env = sanitized_subprocess_env()
    assert "ANTHROPIC_API_KEY" not in env
    assert "GEMINI_API_KEY" not in env

    claude_proc = MagicMock(
        returncode=0,
        stdout=json.dumps({"result": "Claude plan ok", "session_id": "c-1", "usage": {"input_tokens": 50, "cache_read_input_tokens": 200, "output_tokens": 20}}),
        stderr="",
    )
    with patch("app.adapters.shutil.which", return_value="claude"), patch("app.adapters.subprocess.run", return_value=claude_proc) as m:
        res = ClaudeAdapter().send("Plan this", "plan", "read-only", model="sonnet", work_dir=str(tmp_path))
    assert res.ok is True
    assert res.usage["cache_read_tokens"] == 200
    assert "ANTHROPIC_API_KEY" not in m.call_args[1]["env"]

    agy_proc = MagicMock(returncode=0, stdout="Gemini check ok", stderr="")
    with patch("app.adapters.shutil.which", return_value="agy"), patch("app.adapters.subprocess.run", return_value=agy_proc) as m2:
        res2 = GeminiAdapter().send("Check this", "review_plan", "read-only", work_dir=str(tmp_path))
    assert res2.ok is True
    assert "-p" not in m2.call_args[0][0]
    assert "GEMINI_API_KEY" not in m2.call_args[1]["env"]


def test_gemini_blocked_command_is_said_in_plain_words(tmp_path: Path):
    raw = ('agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was '
           "auto-denied. Add an allow-rule under permissions.allow in settings.json. Alternatively, re-run with "
           "--dangerously-skip-permissions to auto-approve all tools.")
    with patch("app.adapters.shutil.which", return_value="agy"), \
         patch("app.adapters.subprocess.run", return_value=MagicMock(returncode=0, stdout="", stderr=raw)) as run:
        res = GeminiAdapter().send("Build this", "build", "write", work_dir=str(tmp_path))
    assert not res.ok and "run a command" in res.error and "blocked" in res.error
    assert "dangerously" not in res.error and "settings.json" not in res.error
    assert not any("dangerously" in part for part in run.call_args[0][0])
    with patch("app.adapters.shutil.which", return_value="agy"), \
         patch("app.adapters.subprocess.run", return_value=MagicMock(returncode=1, stdout="", stderr="quota is used up")):
        assert "quota is used up" in GeminiAdapter().send("Build this", "build", "write", work_dir=str(tmp_path)).error


def test_guards_apply_to_every_adapter(tmp_path: Path):
    proj = tmp_path / "proj"
    proj.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()

    spies = {
        "claude": SpyAdapter("claude"),
        "gemini": SpyAdapter("gemini"),
        "gpt": SpyAdapter("gpt", is_fake=False),
    }
    reg = AdapterRegistry(adapters=spies)

    for agent in ("claude", "gemini", "gpt"):
        # 1. Secret path blocked
        r_env = reg.send(agent, "hello", "chat", "read-only", work_dir=str(proj / ".env"), project_folder=str(proj))
        assert r_env.ok is False
        assert "Guard blocked" in r_env.error

        # 2. Folder boundary blocked
        r_out = reg.send(agent, "hello", "chat", "read-only", work_dir=str(outside), project_folder=str(proj))
        assert r_out.ok is False
        assert "Guard blocked" in r_out.error

        # 3. Secret material in prompt blocked
        r_key = reg.send(
            agent,
            "Use key sk-proj-abcdefghijklmnopqrstuvwxyz123456",
            "chat",
            "read-only",
            work_dir=str(proj),
            project_folder=str(proj),
        )
        assert r_key.ok is False
        assert "Guard blocked" in r_key.error

        # Underlying adapter must NEVER have been invoked for any blocked call!
        assert len(spies[agent].calls) == 0

    # Also verify FakeGPT inside AdapterRegistry is equally guarded
    fake_reg = AdapterRegistry(gpt_mode="fake")
    r_fake_blocked = fake_reg.send("gpt", "OPENAI_API_KEY=secret123", "chat", "read-only", work_dir=str(proj), project_folder=str(proj))
    assert r_fake_blocked.ok is False
    assert "Guard blocked" in r_fake_blocked.error


def test_role_self_check_warning_and_chat_targets():
    assert check_role_warnings({"builder": "gemini", "checker_1": "claude", "checker_2": "gpt"}) == []
    assert check_role_warnings({"builder": "gemini", "checker_1": "gemini", "checker_2": "gpt"}) == [SELF_CHECK_WARNING]
    assert check_role_warnings({"builder": "gpt", "checker_1": "claude", "checker_2": "gpt"}) == [SELF_CHECK_WARNING]

    assert parse_chat_target("What do you all think?") == ("all", "What do you all think?")
    assert parse_chat_target("@claude check this") == ("claude", "check this")
    assert parse_chat_target("@gpt review index.html") == ("gpt", "review index.html")
    assert parse_chat_target("@note reminder only") == ("note", "reminder only")
    assert parse_chat_target("Quick summary?", explicit_target="both") == ("both", "Quick summary?")


def test_merge_gate_agree_disagree_missing_verdict_and_fake_gpt_block():
    assert parse_verdict("Looks good.\nSCORE: 9/10\nSAFE TO MERGE") == "SAFE TO MERGE"
    assert parse_verdict("Found a bug.\nSCORE: 5/10\nNOT SAFE") == "NOT SAFE"
    assert parse_verdict("Everything looks safe to merge!") == "MISSING_VERDICT"

    # 1. Both agree SAFE TO MERGE (real)
    g_ok = evaluate_merge_gate(
        [
            {"agent": "claude", "ok": True, "text": "Clean.\nSCORE: 9/10\nSAFE TO MERGE", "is_fake": False, "score": 9},
            {"agent": "gpt", "ok": True, "text": "Clean.\nSCORE: 8/10\nSAFE TO MERGE", "is_fake": False, "score": 8},
        ]
    )
    assert g_ok["passed"] is True
    assert g_ok["verdict"] == "SAFE TO MERGE"

    # 2. Disagree (one SAFE, one NOT SAFE)
    g_dis = evaluate_merge_gate(
        [
            {"agent": "claude", "ok": True, "text": "Looks good.\nSCORE: 9/10\nSAFE TO MERGE", "is_fake": False, "score": 9},
            {"agent": "gpt", "ok": True, "text": "1. Bug in nav.\nSCORE: 5/10\nNOT SAFE", "is_fake": False, "score": 5},
        ]
    )
    assert g_dis["passed"] is False
    assert g_dis["disagreed"] is True
    assert g_dis["verdict"] == "NOT SAFE"

    # 3. Missing verdict line fails closed
    g_miss = evaluate_merge_gate(
        [
            {"agent": "claude", "ok": True, "text": "Looks good.\nSCORE: 9/10\nSAFE TO MERGE", "is_fake": False, "score": 9},
            {"agent": "gpt", "ok": True, "text": "Looks totally fine to me!", "is_fake": False, "score": None},
        ]
    )
    assert g_miss["passed"] is False
    assert g_miss["reviews"][1]["verdict"] == "MISSING_VERDICT"

    # 4. FakeGPT on a real project NEVER counts -> "GPT check not done" and stays closed
    g_fake_real = evaluate_merge_gate(
        [
            {"agent": "claude", "ok": True, "text": "Clean.\nSCORE: 9/10\nSAFE TO MERGE", "is_fake": False, "score": 9},
            {"agent": "gpt", "ok": True, "text": "[FAKE GPT] SAFE TO MERGE", "is_fake": True, "score": 8},
        ],
        allow_fake_gpt=False,
    )
    assert g_fake_real["passed"] is False
    assert g_fake_real["fake_gpt_blocked"] is True
    assert "GPT check not done" in g_fake_real["summary"]
    assert "GPT check not done" in g_fake_real["reviews"][1]["reason"]

    # 5. FakeGPT explicitly allowed in demo/tests -> can pass
    g_fake_demo = evaluate_merge_gate(
        [
            {"agent": "claude", "ok": True, "text": "Clean.\nSCORE: 9/10\nSAFE TO MERGE", "is_fake": False, "score": 9},
            {"agent": "gpt", "ok": True, "text": "[FAKE GPT]\nSCORE: 8/10\nSAFE TO MERGE", "is_fake": True, "score": 8},
        ],
        allow_fake_gpt=True,
    )
    assert g_fake_demo["passed"] is True
    assert g_fake_demo["verdict"] == "SAFE TO MERGE"


def test_parse_verdict_requires_last_non_empty_line():
    assert parse_verdict("Notes\nSAFE TO MERGE\n\n   \n") == "SAFE TO MERGE"
    assert parse_verdict("Issues\nNOT SAFE\n  ") == "NOT SAFE"
    assert parse_verdict("") == "MISSING_VERDICT"
    assert parse_verdict("   \n\n") == "MISSING_VERDICT"

    # Verdict NOT on the last non-empty line MUST return MISSING_VERDICT!
    assert parse_verdict("SAFE TO MERGE\nWait, found a bug on line 40!") == "MISSING_VERDICT"
    assert parse_verdict("NOT SAFE\nActually maybe ignore that.") == "MISSING_VERDICT"
    assert parse_verdict("Line 1: SAFE TO MERGE\nSCORE: 9/10") == "MISSING_VERDICT"

    # And evaluate_merge_gate must fail closed when verdict is not on the last non-empty line
    g = evaluate_merge_gate(
        [
            {"agent": "claude", "ok": True, "text": "Clean.\nSAFE TO MERGE", "is_fake": False, "score": 9},
            {"agent": "gpt", "ok": True, "text": "SAFE TO MERGE\nHold on, check auth.py", "is_fake": False, "score": 7},
        ]
    )
    assert g["passed"] is False
    assert g["reviews"][1]["verdict"] == "MISSING_VERDICT"


def test_codex_tools_open_project_read_only_and_report_failed_reads(tmp_path):
    events = [
        {"type": "item.completed", "item": {"type": "command_execution", "status": "failed", "exit_code": None}},
        {"type": "item.completed", "item": {"type": "agent_message", "text": "invented answer"}},
    ]
    proc = MagicMock(returncode=0, stdout="\n".join(map(json.dumps, events)), stderr="")
    with patch("app.adapters.shutil.which", return_value="codex.cmd"), patch(
        "app.adapters.subprocess.run", return_value=proc
    ) as run:
        result = CodexAdapter().send("Read sample.txt", "chat_tools", "read-only", work_dir=str(tmp_path))
    cmd = run.call_args.args[0]
    assert run.call_args.kwargs["cwd"] == cmd[cmd.index("--cd")+1] == str(tmp_path)
    assert cmd[cmd.index("--sandbox")+1] == "read-only"
    assert not result.ok and "could not read" in result.error.lower()
    assert "invented" not in result.text
