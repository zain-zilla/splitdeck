import json
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner


def test_web_permissions_are_for_this_run_only(tmp_path):
    registry = AdapterRegistry(gpt_mode="codex")
    with patch("app.adapters.shutil.which", side_effect=lambda name: name), patch(
        "app.adapters._run_cli", side_effect=TimeoutError()
    ) as run:
        for agent in ("claude", "gemini", "gpt"):
            try:
                registry.send(agent, "news", "web", "read-only", session_id="prior",
                              work_dir=str(tmp_path), extra_dirs=[str(tmp_path)])
            except TimeoutError:
                pass
            args, kwargs = run.call_args
            cmd = args[0]
            assert "prior" not in cmd and "--add-dir" not in cmd
            assert Path(kwargs["cwd"]) != tmp_path and kwargs["timeout"] <= 90
            if agent == "claude":
                assert cmd[cmd.index("--tools")+1] == cmd[cmd.index("--allowedTools")+1] == "WebSearch,WebFetch"
                assert "--strict-mcp-config" in cmd and "--safe-mode" in cmd
            if agent == "gpt":
                assert {"web_search=live", "read-only", "--ignore-user-config", "--ephemeral"} <= set(cmd)
                assert {"shell_tool","unified_exec","plugins","apps","view_image"} <= {
                    cmd[i+1] for i, flag in enumerate(cmd) if flag == "--disable"}
            if agent == "gemini":
                rules = json.loads(cmd[cmd.index("--settings")+1])["permissions"]
                assert rules["allow"] == ["read_url(*)"]
                assert {"read_file(*)","write_file(*)","command(*)","execute_url(*)","mcp(*)","unsandboxed(*)"} <= set(rules["deny"])


def test_web_never_sends_project_or_history(tmp_path):
    calls = []

    class Adapter:
        name = "claude"
        is_fake = False

        def send(self, **request):
            calls.append(request)
            return AdapterResult(ok=True, text="2026-12-26: New report. https://example.org/news", model="test")

    db = Database(tmp_path / "web.db")
    pid = db.create_project("PrivateTitle", str(tmp_path), [], "PrivateBrief")["id"]
    db.add_message(pid, "zilla", "PrivateHistory", "chat")
    runner = CliAgentRunner(registry=AdapterRegistry(adapters={"claude": Adapter()}))
    client = TestClient(create_app(db=db, runner=runner))
    data = client.post(f"/api/projects/{pid}/chat", json={
        "target":"claude", "text":"Space news", "use_tools":True, "web":True}).json()
    assert data["ok"] and len(calls) == 1
    call = calls[0]
    assert call["role"] == "web" and call["mode"] == "read-only"
    assert "Space news" in call["prompt"] and "Private" not in call["prompt"]
    assert not call["session_id"] and not call["work_dir"] and not call["extra_dirs"]
