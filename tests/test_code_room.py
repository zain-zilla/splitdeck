from __future__ import annotations

import re
from pathlib import Path

from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app


def _extract_code_token(html: str) -> str:
    m = re.search(r'<meta\s+name="splitdeck-code-token"\s+content="([^"]+)"', html)
    assert m, "index.html must include splitdeck-code-token meta tag"
    return m.group(1)


def test_step1_code_room_shell_token_and_css_variables(tmp_path: Path):
    root = Path(__file__).resolve().parent.parent

    # 1. CSS uses ONLY CSS variables (no hardcoded hex/rgb/hsl colors) so themes work automatically
    css = (root / "static" / "code-room.css").read_text(encoding="utf-8")
    css_no_comments = re.sub(r"/\*[\s\S]*?\*/", "", css)
    assert not re.search(r":[^;{}]*#[0-9a-fA-F]{3,8}\b", css_no_comments), "code-room.css must not hardcode hex colors"
    assert not re.search(r"\b(?:rgba?|hsla?)\s*\(", css_no_comments, re.I), "code-room.css must not hardcode rgb/hsl colors"
    assert "--comic-ink" in css and "--comic-paper" in css and "--comic-hot" in css
    assert "min-height: 44px" in css

    # 2. JS uses safe DOM creation (never innerHTML / insertAdjacentHTML / document.write)
    js = (root / "static" / "code-room.js").read_text(encoding="utf-8")
    assert "innerHTML" not in js and "outerHTML" not in js and "insertAdjacentHTML" not in js

    # 3. Cache name bumped in sw.js and new assets included
    sw = (root / "static" / "sw.js").read_text(encoding="utf-8")
    assert "splitdeck-shell-code-room-v1" in sw
    assert "/static/code-room.css" in sw and "/static/code-room.js" in sw

    # 4. Per-start secret token injected into "/" and differs across server starts
    app1 = create_app(db=Database(tmp_path / "a.db"), env_path=tmp_path / ".env")
    app2 = create_app(db=Database(tmp_path / "b.db"), env_path=tmp_path / ".env")
    c1 = TestClient(app1, base_url="http://127.0.0.1:8766")
    c2 = TestClient(app2, base_url="http://127.0.0.1:8766")

    r1 = c1.get("/")
    r2 = c2.get("/")
    assert r1.status_code == 200 and r2.status_code == 200
    assert "id=\"btnCode\"" in r1.text and "id=\"comicMoreCode\"" in r1.text and "id=\"codeRoomView\"" in r1.text
    t1 = _extract_code_token(r1.text)
    t2 = _extract_code_token(r2.text)
    assert len(t1) >= 24 and t1 != t2

    # 5. Status reports can_run=True ONLY on 127.0.0.1, False on other hosts
    st_local = c1.get("/api/code/status").json()
    assert st_local["ok"] is True and st_local["can_run"] is True

    c_remote = TestClient(app1, base_url="http://192.168.1.50:8766")
    st_remote = c_remote.get("/api/code/status").json()
    assert st_remote["ok"] is True and st_remote["can_run"] is False
