"""Offline boundary, real branch and complete UI flow for the separate launcher."""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import sys
import threading
import time

import pytest
import uvicorn
from fastapi.testclient import TestClient

from demo.server import app


def test_offline_through_startup_story_and_restart():
    # A fresh interpreter catches import-time side effects and contains the audit hook.
    script = r"""
import sys, os
violations = []
def audit(event, args):
    # On Windows asyncio builds its internal socketpair over loopback.
    if event == "socket.connect" and args[1][0] in ("127.0.0.1", "::1"):
        return
    if event in ("open", "sqlite3.connect"):
        path = str(args[0]).replace("\\", "/").lower()
        if path.split("/")[-1] not in (".env", "splitdeck.db") and "/zilla vault/" not in path:
            return
    elif event not in ("subprocess.Popen", "os.system", "os.exec", "os.spawn", "os.startfile",
                       "socket.connect", "socket.getaddrinfo", "socket.sendto", "urllib.Request"):
        return
    violations.append(event)
    raise AssertionError(event)
sys.addaudithook(audit)
from demo.server import app
from fastapi.testclient import TestClient
assert "app.main" not in sys.modules and "app.adapters" not in sys.modules
with TestClient(app, base_url="http://127.0.0.1:8766") as client:
    for path in ("/", "/static/demo.js", "/static/demo.css", "/static/host-face.js", "/static/robots.js"):
        assert client.get(path).status_code == 200
    state = client.get("/story").json()
    for action in ("plan", "build", "test", "fix", "reset"):
        response = client.post("/story/"+action, headers={"X-Story":state["revision"]})
        assert response.is_success
        state = response.json()
    assert state["stage"] == "start"
assert not violations, violations
"""
    subprocess.run([sys.executable, "-B", "-c", script], check=True, timeout=30)


@pytest.fixture
def client():
    with TestClient(app, base_url="http://127.0.0.1:8766") as session:
        yield session


def step(client, action, status=200):
    token = client.get("/story").json()["revision"]
    result = client.post("/story/" + action, headers={"X-Story": token})
    assert result.status_code == status
    return result.json()


def test_branch_and_checks(client):
    project = app.state.story.project
    main = project / ".git/refs/heads/main"
    base = main.read_bytes()
    step(client, "plan")
    assert not (project / "countdown.py").exists()
    build = step(client, "build")
    assert build["code"] == (project / "countdown.py").read_text()
    assert (project / ".git/HEAD").read_text().strip() == "ref: refs/heads/studio-countdown"
    bug = step(client, "test")
    assert bug["failed"] == ["test_stops_at_zero"] and bug["passed"] == 2
    assert bug["ticks"] == [3, 2, 1, 0, -1]
    fixed = step(client, "fix")
    assert fixed["head"] != build["head"] and fixed["code"] != build["code"]
    assert fixed["ticks"] == [3, 2, 1, 0] and fixed["passed"] == 3 and not fixed["failed"]
    assert fixed["stage"] == "ready"
    step(client, "merge", 409)
    assert main.read_bytes() == base
    if shutil.which("git"):
        def git(*args):
            return subprocess.check_output(["git", *args], cwd=project, text=True).strip()
        git("fsck", "--strict")
        assert git("status", "--porcelain") == ""
        assert git("diff", "--name-only", "main", "HEAD") == "countdown.py"
        assert git("show", "HEAD~1:countdown.py") == build["code"].strip()
        assert git("show", "HEAD:countdown.py") == fixed["code"].strip()


def test_only_demo_actions_and_assets(client):
    for path in ("/api/projects", "/api/merge", "/api/voice/status", "/static/app.js", "/static/index.html", "/docs"):
        assert client.get(path).status_code == 404
    assert client.get("/", headers={"host": "example.invalid"}).status_code == 400
    assert client.post("/story/plan").status_code == 409
    assert client.get("/?demo=false").headers["permissions-policy"].startswith("microphone=()")
    assert "connect-src 'self'" in client.get("/").headers["content-security-policy"]
    step(client, "fix", 409)
    assert client.get("/story").json()["stage"] == "start"


def test_restart_drops_old_data_and_clicks():
    roots = []
    for _ in range(2):
        with TestClient(app, base_url="http://localhost") as c:
            root = app.state.story.root
            assert root not in roots and app.state.story.database.parent == root
            assert app.state.story.project.parent == root
            assert c.get("/story").json()["stage"] == "start"
            old = step(c, "plan")
            step(c, "build")
            assert step(c, "reset")["stage"] == "start"
            assert not root.exists()
            assert c.post("/story/build", headers={"X-Story": old["revision"]}).status_code == 409
            roots.extend([root, app.state.story.root])
        assert not any(p.exists() for p in roots)


def test_another_program_on_the_first_port():
    from demo.__main__ import PORTS, free_port
    with socket.socket() as other, socket.socket() as ours:
        try:
            other.bind(("127.0.0.1", PORTS[0]))
        except OSError:
            pass                                    # somebody has it already, just as good
        assert free_port(ours) in PORTS[1:]


def test_modified_sample_never_runs(client):
    step(client, "plan")
    step(client, "build")
    (app.state.story.project / "countdown.py").write_text("raise RuntimeError()")
    step(client, "test", 409)
    assert step(client, "reset")["stage"] == "start"


def test_demo_browser(tmp_path):
    browser = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or next(
        (p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                     r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") if Path(p).exists()), None)
    if not browser or not shutil.which("node"):
        pytest.skip("Browser checks require Chrome or Edge and Node")
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(250):
                if server.started:
                    break
                time.sleep(.02)
            assert server.started
            subprocess.run(["node", str(Path(__file__).with_suffix(".js")), browser,
                            str(tmp_path / "browser"), url], check=True, timeout=120)
        finally:
            server.should_exit = True
            thread.join(10)
