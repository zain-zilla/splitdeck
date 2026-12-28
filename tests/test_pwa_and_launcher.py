from __future__ import annotations

import shutil
import struct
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
    assert manifest["theme_color"] == manifest["background_color"] == "#050708"
    assert len(manifest["icons"]) == 3
    assert {icon["src"]: (icon["sizes"], icon["type"], icon.get("purpose", "any"))
            for icon in manifest["icons"]} == {
        "/static/icon-192.png?v=3": ("192x192", "image/png", "any"),
        "/static/icon-512.png?v=3": ("512x512", "image/png", "any"),
        "/static/icon-maskable-512.png?v=3": ("512x512", "image/png", "maskable"),
    }

    r_sw = client.get("/sw.js")
    assert r_sw.status_code == 200
    sw_text = r_sw.text
    # Network-first & never cache /api/
    assert "/api/" in sw_text
    assert 'cache: "no-store"' in sw_text

    icons = {icon["src"]: int(icon["sizes"].split("x")[0]) for icon in manifest["icons"]}
    assert r_index.text.count('rel="icon"') == 3
    for size in (16, 32, 48):
        url = f"/static/favicon-{size}.png?v=3"
        assert f'rel="icon" type="image/png" sizes="{size}x{size}" href="{url}"' in r_index.text
        icons[url] = size
    for url, size in icons.items():
        response = client.get(url)
        assert response.status_code == 200
        assert response.headers["content-type"] == "image/png"
        assert response.content.startswith(b"\x89PNG\r\n\x1a\n")
        assert struct.unpack_from(">II", response.content, 16) == (size, size)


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


def test_launcher_version_decision_reuse_restart_busy_and_legacy_prompt():
    powershell = shutil.which("powershell.exe") or shutil.which("pwsh")
    if not powershell:
        pytest.skip("PowerShell is required to test the Windows launcher")

    root = Path(__file__).resolve().parent.parent
    ps1_path = str(root / "Start SplitDeck.ps1")
    script = f"""
    . '{ps1_path}' -NoRun
    $a = Resolve-RunningSplitDeckAction -Health ([pscustomobject]@{{ status='ok'; app='splitdeck'; code_version='abc123'; busy=$false }}) -ExpectedCodeVersion 'abc123'
    $b = Resolve-RunningSplitDeckAction -Health ([pscustomobject]@{{ status='ok'; app='splitdeck'; code_version='old999'; busy=$false }}) -ExpectedCodeVersion 'abc123'
    $c = Resolve-RunningSplitDeckAction -Health ([pscustomobject]@{{ status='ok'; app='splitdeck'; code_version='old999'; busy=$true }}) -ExpectedCodeVersion 'abc123'
    $d = Resolve-RunningSplitDeckAction -Health ([pscustomobject]@{{ status='ok'; app='splitdeck' }}) -ExpectedCodeVersion 'abc123'
    Write-Output "$a|$b|$c|$d"
    """
    result = subprocess.run(
        [powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        capture_output=True, text=True, check=True,
    )
    assert result.stdout.strip() == "reuse|restart|wait_busy|ask_legacy", result.stderr


def test_launcher_auto_detects_codex_login_when_gpt_mode_unset():
    powershell = shutil.which("powershell.exe") or shutil.which("pwsh")
    if not powershell:
        pytest.skip("PowerShell is required to test the Windows launcher")

    root = Path(__file__).resolve().parent.parent
    ps1_path = str(root / "Start SplitDeck.ps1")
    script = f"""
    . '{ps1_path}' -NoRun
    # Case 1: GPT_MODE unset + codex logged in -> codex
    Remove-Item Env:GPT_MODE -ErrorAction SilentlyContinue
    function Test-CodexLoggedIn {{ return $true }}
    $m1 = Resolve-DefaultGptMode

    # Case 2: GPT_MODE unset + codex NOT logged in -> fake
    Remove-Item Env:GPT_MODE -ErrorAction SilentlyContinue
    function Test-CodexLoggedIn {{ return $false }}
    $m2 = Resolve-DefaultGptMode

    # Case 3: GPT_MODE already explicitly set -> respected
    $env:GPT_MODE = 'fake'
    function Test-CodexLoggedIn {{ return $true }}
    $m3 = Resolve-DefaultGptMode

    Write-Output "$m1|$m2|$m3"
    """
    result = subprocess.run(
        [powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        capture_output=True, text=True, check=True,
    )
    # Grab last non-empty line in case Resolve-DefaultGptMode printed a user notice
    lines = [ln.strip() for ln in result.stdout.splitlines() if ln.strip()]
    assert lines[-1] == "codex|fake|fake", result.stderr


def test_launcher_stop_only_verifies_splitdeck_uvicorn_process():
    root = Path(__file__).resolve().parent.parent
    ps1 = (root / "Start SplitDeck.ps1").read_text(encoding="utf-8")
    assert "compute_code_version" in ps1
    assert "code_version" in ps1
    assert "busy" in ps1
    assert "Resolve-RunningSplitDeckAction" in ps1
    assert "Resolve-DefaultGptMode" in ps1
    assert "Stop-OnlySplitDeckServer" in ps1
    assert "app.main:app" in ps1
    assert "login" in ps1 and "status" in ps1


def test_the_shortcut_and_the_window_in_front():
    root = Path(__file__).resolve().parent.parent
    raw = (root / "Start SplitDeck.ps1").read_bytes()
    raw.decode("ascii")  # Windows PowerShell 5 reads other letters wrong
    ps1 = raw.decode("ascii")
    assert "[switch]$Shortcut" in ps1 and "[switch]$Quiet" in ps1
    assert '"Desktop"' in ps1 and '"Programs"' in ps1 and "SplitDeck.lnk" in ps1
    assert "SetForegroundWindow" in ps1 and "IsIconic" in ps1
    assert (root / "static" / "splitdeck.ico").read_bytes()[:4] == b"\x00\x00\x01\x00"
    # The title the launcher looks for is the title of the page.
    title = (root / "static" / "index.html").read_text(encoding="utf-8").split("<title>")[1].split("</title>")[0]
    assert "SplitDeck \u00b7 Claude + Gemini" in title and '"SplitDeck " + [char]0x00B7 + " Claude + Gemini"' in ps1
