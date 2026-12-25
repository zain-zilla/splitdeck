from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app


def test_health_and_pwa_assets(tmp_path: Path):
    client = TestClient(create_app(db=Database(tmp_path / "pwa.db")))

    r_health = client.get("/api/health")
    assert r_health.status_code == 200
    h = r_health.json()
    assert h["status"] == "ok"
    assert h["app"] == "splitdeck"
    assert h["gpt_mode"] in ("fake", "codex")

    r_index = client.get("/")
    assert r_index.status_code == 200
    assert 'rel="manifest"' in r_index.text
    assert "/manifest.webmanifest" in r_index.text

    r_man = client.get("/manifest.webmanifest")
    assert r_man.status_code == 200
    manifest = r_man.json()
    assert manifest["name"] == "SplitDeck"
    assert manifest["display"] == "standalone"
    assert len(manifest["icons"]) >= 2

    r_sw = client.get("/sw.js")
    assert r_sw.status_code == 200
    sw_text = r_sw.text
    # Network-first & never cache /api/
    assert "/api/" in sw_text
    assert 'cache: "no-store"' in sw_text

    assert client.get("/static/icon-192.png").status_code == 200
    assert client.get("/static/icon-512.png").status_code == 200


def test_start_script_uses_python_m_uvicorn_and_checks_health():
    root = Path(__file__).resolve().parent.parent
    ps1 = (root / "Start SplitDeck.ps1").read_text(encoding="utf-8")
    bat = (root / "Start SplitDeck.bat").read_text(encoding="utf-8")

    assert "uvicorn.exe" not in ps1
    assert ".venv\\Scripts\\python.exe" in ps1
    assert '"-m", "uvicorn"' in ps1
    assert "/api/health" in ps1
    assert '$resp.app -eq "splitdeck"' in ps1
    assert "not SplitDeck" in ps1
    assert "msedge" in ps1
    assert "Start SplitDeck.ps1" in bat


def test_single_edge_candidate_uses_full_path():
    powershell = shutil.which("powershell.exe") or shutil.which("pwsh")
    if not powershell:
        pytest.skip("PowerShell is required to test the Windows launcher")

    root = Path(__file__).resolve().parent.parent
    ps1 = (root / "Start SplitDeck.ps1").read_text(encoding="utf-8")
    start = ps1.index("function Open-SplitDeckWindow")
    window_function = ps1[start : ps1.index("\n}", start) + 2]
    edge = r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"
    script = f"""
    {window_function}
    function Get-Command {{}}
    function Test-Path {{ $args[0] -eq '{edge}' }}
    function Start-Process($FilePath) {{ $FilePath }}
    Open-SplitDeckWindow
    """
    result = subprocess.run(
        [powershell, "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True, text=True, check=True,
    )
    assert result.stdout.strip() == edge
