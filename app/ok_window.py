"""Page can inspect the queue or raise its window. Decisions stay native."""
import os
import socket
import subprocess
import sys
from pathlib import Path

from fastapi import HTTPException
from okbox import channel
from okbox.rules import BUILD, CHECK, EXTRA, MERGE, PUSH, RESTART, TESTS, UNDO  # noqa: F401


def connection_text():
    script = str(Path(channel.__file__).with_name("ok_hook.py"))
    result = []
    for app, title, file, note in (
        ("claude", "Claude", ".claude/settings.json", "Open this project in Claude. Automatic modes may skip questions."),
        ("codex", "Codex", ".codex/hooks.json", "Trust the project and approve the hook in Settings → Hooks or /hooks."),
        ("agy", "Antigravity", ".agents/hooks.json", "Trust the folder. Its own sandbox may still block this."),
    ):
        args = ["-I", script, app]
        cmd = subprocess.list2cmdline([sys.executable, *args])
        hook = dict(type="command", command=cmd, timeout=150)
        entry = dict(hooks=[hook])
        content = {"hooks": {"PermissionRequest": [entry]}}
        if app == "claude":
            hook.update(command=sys.executable, args=args)
            entry.update(matcher="Bash|PowerShell")
        elif app == "codex":
            hook.update(commandWindows=cmd, statusMessage="Waiting for the OK box")
        else:
            entry.update(matcher="run_command")
            content = {"splitdeck": {"PreToolUse": [entry]}}
        result.append(dict(name=title, file=file, note=note, settings=content))
    return result


def status(action="status"):
    try:
        return channel.call({"action": action}, timeout=.65)
    except (ValueError, OSError):
        return dict(open=False, waiting=0, serial=0, other=port_used())


def port_used():
    try:
        socket.create_connection((channel.HOST, channel.PORT), timeout=.3).close()
        return True
    except OSError:
        return False


def start_box():
    """Opens the window. That alone never answers anything."""
    root = Path(channel.__file__).resolve().parents[1]
    quiet = Path(sys.executable).with_name("pythonw.exe")
    subprocess.Popen([str(quiet if quiet.is_file() else sys.executable), "-m", "okbox.ok_box"], cwd=root,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0)


def require_click(project, tool, command):
    try:
        result = channel.call(dict(app="deck", folder=project["folder"], tool=tool, command=command))
    except (ValueError, OSError):
        raise HTTPException(409, "The OK box is closed. Open it in the project list (\"Open the OK box\"), then try again. Nothing was started.") from None
    if result.get("answer") != "allow":
        raise HTTPException(409, result.get("reason") or "No yes in the OK box. Nothing was started.")


def confirm_plan(project, approval):
    target = approval.get("target_path") or "Files in this project"
    require_click(project, EXTRA if approval["kind"] == "folder_boundary" else BUILD,
                  f"Builder  {project['roles']['builder']}\n{approval['summary']}\n{target}")


def register(app):
    app.get("/api/ok-box/connect")(connection_text)

    @app.get("/api/ok-box")
    def waiting():
        return status()

    @app.post("/api/ok-box/focus")
    def focus():
        result = status("focus")
        if not result["open"] and not result["other"]:
            start_box()
            result["starting"] = True
        return result
