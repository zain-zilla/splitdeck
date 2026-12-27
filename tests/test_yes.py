from unittest.mock import patch

import pytest
from fastapi import HTTPException

from app import ok_window


def test_settings_files():
    claude, codex, agy = [item["settings"] for item in ok_window.connection_text()]
    entry = claude["hooks"]["PermissionRequest"][0]
    assert entry["matcher"] == "Bash|PowerShell"
    assert entry["hooks"][0]["args"][-1] == "claude"
    assert " codex" in codex["hooks"]["PermissionRequest"][0]["hooks"][0]["commandWindows"]
    assert agy["splitdeck"]["PreToolUse"][0]["hooks"][0]["timeout"] > 130


def test_closed_and_silent():
    with patch.object(ok_window.channel, "call", side_effect=OSError):
        assert not ok_window.status()["open"]
        with pytest.raises(HTTPException):
            ok_window.require_click({"folder":"x"}, "test", "git merge")
    for answer in ("deny", "none", True, "approved"):
        with patch.object(ok_window.channel, "call", return_value={"answer":answer}):
            with pytest.raises(HTTPException):
                ok_window.require_click({"folder":"x"}, "test", "git merge")
