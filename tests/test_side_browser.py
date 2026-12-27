"""Muted Chrome with a temporary project, seeded answers and no external services."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.db import Database
from app.main import create_app


def test_side_browser(tmp_path):
    chrome = os.environ.get("CHROME_PATH") or shutil.which("google-chrome") or next(
        (p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                     r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe") if Path(p).exists()), None)
    if not chrome or not shutil.which("node"):
        pytest.skip("Needs Chrome and Node")
    class LocalProgram(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<script>parent.postMessage('local demo','*')</script>")

    db = Database(tmp_path / "demo.db")
    db.create_project("Kitchen", str(tmp_path), [], "Preview")
    db.create_project("Studio", str(tmp_path), [], "Other")
    db.add_message(1, "zilla", "Show me the updated dinner menu.", "chat")
    db.add_message(1, "gpt", "The new menu is in menu.md. I added a vegetarian option.", "chat")
    db.add_message(1, "gemini", "See the daily specials in soup.py.", "chat")
    db.add_message(1, "claude", "Try this layout.\n"+chr(96)*3+"html\n<h1>Dinner</h1>\n"+chr(96)*3, "chat")
    (tmp_path / "menu.md").write_text("# Dinner\n\n**Today’s specials**\n\n- Pumpkin soup\n- Rosemary flatbread\n- Lemon tart", encoding="utf-8")
    (tmp_path / "soup.py").write_text("def soup():\n    return 'Pumpkin'\n")

    (tmp_path / "unsafe.html").write_text("""<!doctype html>
        <script>
        const violations = new Set();
        document.addEventListener('securitypolicyviolation', e=>violations.add(e.effectiveDirective));
        </script>
        <img src="https://picture.invalid/image.png">
        <script>
        const failed = [];
        for (const read of [() => parent.document, () => localStorage, () => document.cookie,
                            () => {top.location = '/escape'}]) {
          try { read(); failed.push("access"); } catch {}
        }
        if (window.open('/popup')) failed.push('popup');
        for (const action of ['plan','approve/1']) {
          const url = '/api/projects/1/' + action;
          fetch(url,{method:'POST'}).catch(()=>{});
          const form = document.createElement('form');
          form.method='POST'; form.action=url;
          document.body.append(form); form.submit();
        }
        setTimeout(()=>parent.postMessage({blocked:!failed.length, rules:[...violations]},'*'),450);
        </script>""")
    (tmp_path / "leaving.html").write_text("<script>setTimeout(()=>{location='https://leave.invalid/?words'},50)</script>")
    (tmp_path / "loop.html").write_text("<script>parent.postMessage('starting loop','*');setTimeout(()=>{while(true){}},100)</script>")
    (tmp_path / "sample.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"/>')
    (tmp_path / "poster.gif").write_bytes(bytes.fromhex("47494638396101000100800000000000ffffff2c00000000010001000002024401003b"))
    (tmp_path / "guide.pdf").write_bytes(b"%PDF-1.4\n%%EOF")

    def offline(*args, **kwargs):
        raise AssertionError("Offline test")

    app = create_app(db=db, runner=object(), voice_opener=offline, env_path=tmp_path / "unused")
    unexpected = []

    @app.middleware("http")
    async def detect_writes(request, call_next):
        if request.url.path.endswith(("/plan", "/approve/1", "/escape", "/popup", "/chat", "/chat/stream")):
            unexpected.append(request.url.path)
        return await call_next(request)

    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock, HTTPServer(("127.0.0.1", 0), LocalProgram) as local:
        threading.Thread(target=local.serve_forever, daemon=True).start()
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(300):
                if server.started:
                    break
                time.sleep(.025)
            script = Path(__file__).with_suffix(".js")
            result = subprocess.run(["node", str(script), chrome, str(tmp_path / "chrome"), url, str(local.server_port)],
                                    timeout=110, capture_output=True, text=True, encoding="utf-8")
            assert not unexpected
            assert result.returncode == 0, result.stderr
        finally:
            local.shutdown()
            server.should_exit = True
            thread.join(10)
