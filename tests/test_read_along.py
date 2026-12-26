from __future__ import annotations

import base64
import io
import json
import os
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from app.voice import AlignmentPrefixStripper, extract_leading_tag_length


def _silent_mp3_frames(count: int = 12) -> bytes:
    # Valid MPEG1 Layer3 128kbps 44.1kHz stereo frame = 417 bytes (~26.12ms per frame)
    frame = bytes([0xFF, 0xFB, 0x90, 0x64]) + bytes(413)
    return frame * count


def _build_char_alignment(text: str, start_sec: float = 0.0, step: float = 0.04) -> dict[str, list]:
    chars = list(text)
    starts = [round(start_sec + i * step, 4) for i in range(len(chars))]
    ends = [round(start_sec + (i + 1) * step, 4) for i in range(len(chars))]
    return {
        "characters": chars,
        "character_start_times_seconds": starts,
        "character_end_times_seconds": ends,
    }


class FakeNdjsonResponse:
    """Streams JSON chunks just like ElevenLabs /stream/with-timestamps."""

    def __init__(self, objs: list[dict], delay: float = 0.0) -> None:
        self._chunks = [(json.dumps(o) + "\n").encode("utf-8") for o in objs]
        self._i = 0
        self._delay = delay
        self.closed = False

    def read1(self, _size: int = 16384) -> bytes:
        if self._i >= len(self._chunks):
            return b""
        if self._delay:
            time.sleep(self._delay)
        out = self._chunks[self._i]
        self._i += 1
        return out

    def read(self, size: int = 16384) -> bytes:
        return self.read1(size)

    def close(self) -> None:
        self.closed = True


class FakeRawMp3Response:
    def __init__(self, data: bytes) -> None:
        self._chunks = [data[: len(data) // 2], data[len(data) // 2 :]]
        self._i = 0

    def read1(self, _size: int = 16384) -> bytes:
        if self._i >= len(self._chunks):
            return b""
        out = self._chunks[self._i]
        self._i += 1
        return out

    def read(self, size: int = 16384) -> bytes:
        return self.read1(size)

    def close(self) -> None:
        pass


def _make_voice_env(tmp_path: Path) -> Path:
    env = tmp_path / ".env"
    env.write_text(
        "ELEVENLABS_API_KEY=sk_fake_read_along_key_123456\n"
        "ELEVENLABS_VOICE_ID=voice_my_fake\n"
        "ELEVENLABS_COACH_VOICE_ID=voice_coach_fake\n"
        "ELEVENLABS_MODEL_ID=eleven_v4\n",
        encoding="utf-8",
    )
    return env


def test_alignment_prefix_stripper_handles_present_and_omitted_tags():
    # Case 1: ElevenLabs includes `[calm] ` across chunks
    s1 = AlignmentPrefixStripper(7, "[calm] ")
    a1 = _build_char_alignment("[calm] ")
    a2 = _build_char_alignment("Hello world.", start_sec=0.28)
    assert s1.process(a1) is None
    out2 = s1.process(a2)
    assert out2 is not None
    assert "".join(out2["characters"]) == "Hello world."

    # Case 2: ElevenLabs already omitted `[calm] ` from alignment
    s2 = AlignmentPrefixStripper(7, "[calm] ")
    out_direct = s2.process(_build_char_alignment("Hello world."))
    assert out_direct is not None
    assert "".join(out_direct["characters"]) == "Hello world."

    assert extract_leading_tag_length("[calm] Hello") == 7
    assert extract_leading_tag_length("[calm, dry, amused] Hello") == 20
    assert extract_leading_tag_length("Hello") == 0


def test_speak_with_timestamps_strips_style_tag_and_replays_from_cache_with_one_call(tmp_path: Path):
    db = Database(tmp_path / "ra.db")
    env = _make_voice_env(tmp_path)
    calls: list[dict] = []

    def fake_opener(req, timeout=25.0):
        body = json.loads(req.data.decode("utf-8"))
        calls.append({"url": req.full_url, "text": body["text"]})
        tts_text = body["text"]
        assert tts_text.startswith("[calm] ")
        half = len(tts_text) // 2
        audio_b64 = base64.b64encode(_silent_mp3_frames(6)).decode("ascii")
        return FakeNdjsonResponse([
            {"audio_base64": audio_b64, "alignment": _build_char_alignment(tts_text[:half], 0.0, 0.03)},
            {"audio_base64": audio_b64, "alignment": _build_char_alignment(tts_text[half:], half * 0.03, 0.03)},
        ])

    app = create_app(db=db, env_path=env, voice_opener=fake_opener)
    client = TestClient(app)

    payload = {
        "text": "Version 0.4 costs $29.90 in app.js. Second sentence here.",
        "speaker": "host",
        "tone": "professional",
        "voice": "coach12",
        "with_timestamps": True,
    }
    r1 = client.post("/api/voice/speak", json=payload)
    assert r1.status_code == 200
    assert "application/x-ndjson" in r1.headers["content-type"]
    assert r1.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 1
    assert "/stream/with-timestamps?" in calls[0]["url"]

    lines1 = [json.loads(ln) for ln in r1.text.splitlines() if ln.strip()]
    assert len(lines1) == 2
    joined_chars1 = "".join("".join(ln["alignment"]["characters"]) for ln in lines1 if ln.get("alignment"))
    assert not joined_chars1.startswith("[calm]")
    assert joined_chars1 == "Version 0.4 costs $29.90 in app.js. Second sentence here."

    # Replay MUST come from cache with alignment intact and ZERO new ElevenLabs calls!
    r2 = client.post("/api/voice/speak", json=payload)
    assert r2.status_code == 200
    assert "application/x-ndjson" in r2.headers["content-type"]
    assert r2.headers["X-Voice-Cached"] == "1"
    assert len(calls) == 1  # Still only 1 ElevenLabs call!
    lines2 = [json.loads(ln) for ln in r2.text.splitlines() if ln.strip()]
    joined_chars2 = "".join("".join(ln["alignment"]["characters"]) for ln in lines2 if ln.get("alignment"))
    assert joined_chars2 == "Version 0.4 costs $29.90 in app.js. Second sentence here."


def test_failed_timestamps_endpoint_falls_back_once_and_remembers_for_session(tmp_path: Path):
    db = Database(tmp_path / "ra_fail.db")
    env = _make_voice_env(tmp_path)
    calls: list[str] = []

    def fake_opener(req, timeout=25.0):
        calls.append(req.full_url)
        if "/stream/with-timestamps" in req.full_url:
            raise urllib.error.HTTPError(
                req.full_url, 404, "Not Found", hdrs=None, fp=io.BytesIO(b"unsupported")
            )
        return FakeRawMp3Response(_silent_mp3_frames(8))

    app = create_app(db=db, env_path=env, voice_opener=fake_opener)
    client = TestClient(app)

    # First text: tries /stream/with-timestamps (404, not billed), falls back to /stream
    r1 = client.post("/api/voice/speak", json={"text": "First unique line.", "with_timestamps": True})
    assert r1.status_code == 200
    assert "audio/mpeg" in r1.headers["content-type"]
    assert len(calls) == 2
    assert "/stream/with-timestamps?" in calls[0]
    assert "/stream?" in calls[1]

    # Second distinct text: MUST remember that timestamps failed this session -> straight to /stream (1 call!)
    r2 = client.post("/api/voice/speak", json={"text": "Second unique line.", "with_timestamps": True})
    assert r2.status_code == 200
    assert "audio/mpeg" in r2.headers["content-type"]
    assert len(calls) == 3
    assert "/stream?" in calls[2]
    assert "/with-timestamps" not in calls[2]


def test_timestamps_200_with_no_alignment_never_calls_elevenlabs_twice(tmp_path: Path):
    db = Database(tmp_path / "ra_noalign.db")
    env = _make_voice_env(tmp_path)
    calls: list[str] = []
    audio_b64 = base64.b64encode(_silent_mp3_frames(8)).decode("ascii")

    def fake_opener(req, timeout=25.0):
        calls.append(req.full_url)
        if "/stream/with-timestamps" in req.full_url:
            return FakeNdjsonResponse([{"audio_base64": audio_b64, "alignment": None}])
        return FakeRawMp3Response(_silent_mp3_frames(8))

    app = create_app(db=db, env_path=env, voice_opener=fake_opener)
    client = TestClient(app)

    # First call returned audio with NO alignment: MUST stream it with ONLY 1 call (never double-charge!)
    r1 = client.post("/api/voice/speak", json={"text": "Audio without alignment.", "with_timestamps": True})
    assert r1.status_code == 200
    assert len(calls) == 1
    assert "/stream/with-timestamps?" in calls[0]

    # Second distinct text: session remembered no alignment -> goes straight to /stream (1 call!)
    r2 = client.post("/api/voice/speak", json={"text": "Next text after no alignment.", "with_timestamps": True})
    assert r2.status_code == 200
    assert "audio/mpeg" in r2.headers["content-type"]
    assert len(calls) == 2
    assert "/stream?" in calls[1]


def test_timestamps_200_returning_raw_mp3_never_calls_elevenlabs_twice(tmp_path: Path):
    db = Database(tmp_path / "ra_raw.db")
    env = _make_voice_env(tmp_path)
    calls: list[str] = []
    mp3 = _silent_mp3_frames(8)

    def fake_opener(req, timeout=25.0):
        calls.append(req.full_url)
        return FakeRawMp3Response(mp3)

    app = create_app(db=db, env_path=env, voice_opener=fake_opener)
    client = TestClient(app)

    r1 = client.post("/api/voice/speak", json={"text": "Raw mp3 returned.", "with_timestamps": True})
    assert r1.status_code == 200
    assert "audio/mpeg" in r1.headers["content-type"]
    assert r1.content == mp3
    assert len(calls) == 1  # Never called twice!

    r2 = client.post("/api/voice/speak", json={"text": "Second raw mp3 text.", "with_timestamps": True})
    assert r2.status_code == 200
    assert len(calls) == 2
    assert "/stream?" in calls[1]


def _find_browser() -> str | None:
    for p in [
        shutil.which("google-chrome"),
        shutil.which("chrome"),
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ]:
        if p and Path(p).exists():
            return p
    return None


@pytest.mark.skipif(shutil.which("node") is None or _find_browser() is None, reason="Node or Chrome/Edge not installed")
def test_read_along_real_browser(tmp_path: Path):
    browser = _find_browser()
    assert browser is not None

    db = Database(tmp_path / "ra_browser.db")
    proj_dir = tmp_path / "demo_proj"
    proj_dir.mkdir()
    p = db.create_project("Read Along Lab", str(proj_dir), [], "Test read along in browser")

    # Seed round 1: normal + numbers/prices/filenames + HTML injection test + long text for reader scroll
    db.add_message(p["id"], "user", "Explain version 0.4 pricing and safety.", "chat")
    db.add_message(
        p["id"],
        "claude",
        (
            "Version 0.4 costs $29.90 in app.js today. "
            "Second sentence confirms the database backup finished safely. "
            "Third sentence is short and clear."
        ),
        "chat",
    )
    db.add_message(
        p["id"],
        "gemini",
        (
            "<script>window.__raXss=1</script> Literal script tag stays plain text. "
            "<img src=x onerror=\"window.__raXss=2\"> Second literal sentence highlights cleanly."
        ),
        "chat",
    )
    long_sentences = " ".join(
        f"Long reader paragraph sentence number {i} gives enough vertical height to scroll cleanly inside the reader."
        for i in range(1, 28)
    )
    db.add_message(p["id"], "gpt", long_sentences, "chat")
    db.add_message(
        p["id"],
        "speaker",
        (
            "Version 0.4 costs $29.90 in app.js today. "
            "Second sentence confirms the backup finished safely. "
            "Third sentence wraps up the summary cleanly."
        ),
        "speaker_summary",
    )

    env = _make_voice_env(tmp_path)
    el_calls: list[dict] = []
    # ~3.1 seconds of valid silent MP3 (120 frames * 26.12ms ≈ 3.13s)
    chunk_mp3 = base64.b64encode(_silent_mp3_frames(30)).decode("ascii")

    def fake_opener(req, timeout=25.0):
        body = json.loads(req.data.decode("utf-8"))
        tts_text = body["text"]
        el_calls.append({"url": req.full_url, "text": tts_text})

        # Special mode: text containing "NO_ALIGN_TEST" returns raw MP3 with no alignment
        if "NO_ALIGN_TEST" in tts_text:
            return FakeRawMp3Response(_silent_mp3_frames(84))

        # Build explicit sentence-aligned timings spanning 0.0s .. 2.1s across 4 streamed chunks
        # Strip leading [calm] for chunk alignment or keep it (we include it to test real stripping!)
        n = len(tts_text)
        total_sec = 2.1
        step = total_sec / max(1, n)
        q = max(1, n // 4)
        objs = []
        for idx in range(4):
            a = idx * q
            b = n if idx == 3 else min(n, (idx + 1) * q)
            sub = tts_text[a:b]
            align = _build_char_alignment(sub, start_sec=a * step, step=step) if sub else None
            objs.append({"audio_base64": chunk_mp3, "alignment": align})
        return FakeNdjsonResponse(objs, delay=0.01)

    app = create_app(db=db, env_path=env, voice_opener=fake_opener)

    @app.get("/api/test/el-calls")
    def _get_el_calls():
        return {"count": len(el_calls), "calls": el_calls}

    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.time() + 10
            while not server.started and time.time() < deadline:
                time.sleep(0.02)
            assert server.started
            script = Path(__file__).parent / "test_read_along.js"
            res = subprocess.run(
                ["node", str(script), browser, str(tmp_path / "chrome_prof"), url],
                capture_output=True,
                text=True,
                timeout=90,
            )
            if res.returncode != 0:
                pytest.fail(f"test_read_along.js failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        finally:
            server.should_exit = True
            thread.join(timeout=5)
