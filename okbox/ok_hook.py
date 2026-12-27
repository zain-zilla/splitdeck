"""Called by the apps before a step:  python ok_hook.py claude | codex | agy

Failure always goes back to the app.
"""
import json
import sys
from pathlib import Path

if __package__:
    from . import channel
else:  # launched with python -I
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import channel

PORT, WAIT = channel.PORT, 130


def read(app, data):
    """-> folder, tool, command. The command is empty if this step is not for the box."""
    if app == "agy":
        call = data.get("toolCall") or {}
        folders = data.get("workspacePaths") or []
        folder = data.get("cwd") or (folders[0] if folders else "")
        tool, command = call.get("name"), (call.get("args") or {}).get("CommandLine")
        if tool != "run_command":
            command = ""
    else:
        if data.get("hook_event_name") != "PermissionRequest":
            return "", "", ""
        folder, tool, command = data.get("cwd"), data.get("tool_name"), (data.get("tool_input") or {}).get("command")
    if isinstance(command, list):
        command = json.dumps(command, ensure_ascii=False)
    return str(folder or ""), str(tool or ""), command if isinstance(command, str) else ""


def ask_box(app, folder, tool, command):
    data = channel.call(dict(app=app, folder=folder, tool=tool, command=command), PORT, WAIT)
    return data["answer"], data["reason"]


def result(app, answer, reason=""):
    """The exact words each app understands. None means: print nothing, the app asks me itself."""
    why = "Zilla said no" + (": " + reason if reason else "") + ". Do not try another way. Ask him what to do."
    if app == "agy":
        return {"allow": {"decision": "auto_approve"}, "deny": {"decision": "deny", "reason": why},
                "normal": {"decision": "allow"}}.get(answer, {"decision": "ask"})
    if answer not in ("allow", "deny"):
        return None
    decision = {"behavior": "allow"} if answer == "allow" else {"behavior": "deny", "message": why}
    return {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}


def main(app, raw):
    try:
        data = json.loads(raw.decode("utf-8-sig"))
        folder, tool, command = read(app, data)
        if command.strip():
            return result(app, *ask_box(app, folder, tool, command))
        if app == "agy" and tool and tool != "run_command":
            return result(app, "normal")
    except Exception:
        pass
    return result(app, "none")


if __name__ == "__main__":
    app = sys.argv[1] if len(sys.argv) > 1 else ""
    if app in ("claude", "codex", "agy"):
        out = main(app, sys.stdin.buffer.read())
        if out is not None:
            sys.stdout.write(json.dumps(out))      # plain letters only, so no language setting can break it
    sys.exit(0)
