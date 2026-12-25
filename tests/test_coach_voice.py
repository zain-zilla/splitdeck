from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any
import urllib.error

from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from app.voice import (
    COACH_STYLE_TAGS,
    DEFAULT_COACH_VOICE_ID,
    ELEVENLABS_STABILITY_COACH,
    ELEVENLABS_STABILITY_ROBUST,
    clean_text_for_coach,
)


class FakeAudioResponse:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self.closed = False

    def read(self, _size: int = -1) -> bytes:
        return self._chunks.pop(0) if self._chunks else b""

    def close(self) -> None:
        self.closed = True


def _decode_spoken_header(resp) -> str:
    b64 = resp.headers.get("X-Voice-Spoken-B64") or ""
    return base64.b64decode(b64).decode("utf-8") if b64 else ""


def test_clean_text_for_coach_strips_all_tags_and_prepends_server_style_tag() -> None:
    raw = "[calm] [laughs] [upbeat] [custom, tag] Check **line 12** and `[secret_tag]` right now."
    display, tts, blocked, reason = clean_text_for_coach(raw, style="dry_calm")
    assert not blocked and not reason
    assert "[" not in display and "]" not in display
    assert "Check line 12" in display
    assert tts == f"{COACH_STYLE_TAGS['dry_calm']} {display}"
    assert tts.startswith("[calm, dry, amused] ")

    display2, tts2, blocked2, _ = clean_text_for_coach(raw, style="big_brother")
    assert not blocked2
    assert display2 == display
    assert tts2.startswith("[relaxed, teasing, quick] ")

    # Secret material is still strictly blocked
    d3, t3, blk3, rsn3 = clean_text_for_coach("token sk-abcdefghijklmnopqrstuvwxyz1234567890", style="dry_calm")
    assert blk3 is True and d3 == "" and t3 == "" and "secret" in rsn3.lower()


def test_host_defaults_to_coach12_my_voice_uses_env_id_and_cache_distinguishes_all_choices(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    env_file = tmp_path / ".env"
    env_file.write_text(
        "ELEVENLABS_API_KEY=sk_fake_coach_key_1234567890\n"
        "ELEVENLABS_VOICE_ID=host_voice_xyz\n",
        encoding="utf-8",
    )

    calls: list[dict[str, Any]] = []

    def fake_opener(req, timeout=25.0):
        payload = json.loads(req.data.decode("utf-8"))
        calls.append({"url": req.full_url, "body": payload})
        return FakeAudioResponse([f"MP3-{len(calls)}".encode("utf-8")])

    app = create_app(db=db, env_path=env_file, voice_opener=fake_opener)
    client = TestClient(app)

    # 1. Browser sending voice_id is strictly refused (422), and bad speaker/voice are refused (422)
    assert client.post("/api/voice/speak", json={
        "text": "Hello", "speaker": "coach", "voice_id": "attacker_voice_id",
    }).status_code == 422
    assert client.post("/api/voice/speak", json={
        "text": "Hello", "speaker": "narrator",
    }).status_code == 422
    assert client.post("/api/voice/speak", json={
        "text": "Hello", "speaker": "host", "voice": "custom_id",
    }).status_code == 422
    assert len(calls) == 0

    # 2. Host defaults to Coach 12 (wXuDdbP8n96cPgMrD7No), calm tone, stability 0.5
    r_host_default = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "host",
        "tone": "professional",
    })
    assert r_host_default.status_code == 200
    assert r_host_default.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 1
    assert f"/{DEFAULT_COACH_VOICE_ID}/stream" in calls[0]["url"]
    assert calls[0]["body"]["voice_settings"]["stability"] == ELEVENLABS_STABILITY_COACH == 0.5
    assert calls[0]["body"]["text"].startswith("[calm] ")

    # 3. Host with "My voice" uses ELEVENLABS_VOICE_ID from .env, stability 1.0, separate cache key
    r_host_my = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "host",
        "tone": "professional",
        "voice": "my_voice",
    })
    assert r_host_my.status_code == 200
    assert r_host_my.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 2
    assert "/host_voice_xyz/stream" in calls[1]["url"]
    assert calls[1]["body"]["voice_settings"]["stability"] == ELEVENLABS_STABILITY_ROBUST == 1.0

    # 4. Coach uses Coach 12 EVEN if voice="my_voice" is sent, stability 0.5, server-owned style tag
    r_coach_dry = client.post("/api/voice/speak", json={
        "text": "[calm] [whisper] Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "dry_calm",
        "voice": "my_voice",
    })
    assert r_coach_dry.status_code == 200
    assert r_coach_dry.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 3
    assert f"/{DEFAULT_COACH_VOICE_ID}/stream" in calls[2]["url"]
    assert calls[2]["body"]["voice_settings"]["stability"] == ELEVENLABS_STABILITY_COACH == 0.5
    assert calls[2]["body"]["text"] == "[calm, dry, amused] Line 12 needs one bracket."
    # Tag must NEVER appear in X-Voice-Spoken-B64 ("What I read")
    spoken_dry = _decode_spoken_header(r_coach_dry)
    assert spoken_dry == "Line 12 needs one bracket."
    assert "[" not in spoken_dry

    # 5. Replay with exact same coach voice + style + text hits cache (no extra ElevenLabs call)
    r_coach_dry_replay = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "dry_calm",
    })
    assert r_coach_dry_replay.status_code == 200
    assert r_coach_dry_replay.headers["X-Voice-Cached"] == "1"
    assert r_coach_dry_replay.content == r_coach_dry.content
    assert len(calls) == 3

    # 6. Different coach style on same text misses cache and sends big_brother tag
    r_coach_bb = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "big_brother",
    })
    assert r_coach_bb.status_code == 200
    assert r_coach_bb.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 4
    assert calls[3]["body"]["text"] == "[relaxed, teasing, quick] Line 12 needs one bracket."
    assert _decode_spoken_header(r_coach_bb) == "Line 12 needs one bracket."

    # 7. Optional ELEVENLABS_COACH_VOICE_ID in .env overrides Coach 12 ID and cache key
    env_file.write_text(
        "ELEVENLABS_API_KEY=sk_fake_coach_key_1234567890\n"
        "ELEVENLABS_VOICE_ID=host_voice_xyz\n"
        "ELEVENLABS_COACH_VOICE_ID=custom_coach_999\n",
        encoding="utf-8",
    )
    r_coach_override = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "dry_calm",
    })
    assert r_coach_override.status_code == 200
    assert r_coach_override.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 5
    assert "/custom_coach_999/stream" in calls[4]["url"]


def test_only_api_key_needed_for_host_and_coach_and_fallbacks_work(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    env_file = tmp_path / ".env"

    # Case A: No .env / no key -> free browser voice with tag-free spoken_text
    app = create_app(db=db, env_path=env_file)
    client = TestClient(app)
    r_nokey = client.post("/api/voice/speak", json={
        "text": "[upbeat] One button left. Hit it.",
        "speaker": "coach",
        "style": "big_brother",
    })
    assert r_nokey.status_code == 200
    data = r_nokey.json()
    assert data["mode"] == "browser"
    assert data["spoken_text"] == "One button left. Hit it."
    assert "[" not in data["spoken_text"]
    assert "free test voice" in data["reason"].lower()

    # Case B: Only ELEVENLABS_API_KEY (NO ELEVENLABS_VOICE_ID!) -> BOTH host & coach work via Coach 12!
    env_file.write_text("ELEVENLABS_API_KEY=sk_fake_only_key_123456\n", encoding="utf-8")
    calls: list[str] = []

    def ok_opener(req, timeout=25.0):
        calls.append(req.full_url)
        return FakeAudioResponse([b"MP3-OK"])

    app_key_only = create_app(db=db, env_path=env_file, voice_opener=ok_opener)
    c_key = TestClient(app_key_only)
    st = c_key.get("/api/voice/status").json()
    assert st["configured"] is True
    assert st["coach_configured"] is True
    assert st["my_voice_configured"] is False

    r_host_only_key = c_key.post("/api/voice/speak", json={"text": "Summary ready.", "speaker": "host"})
    assert r_host_only_key.status_code == 200
    assert r_host_only_key.headers["content-type"].startswith("audio/mpeg")
    assert f"/{DEFAULT_COACH_VOICE_ID}/stream" in calls[0]

    # Choosing My voice without ELEVENLABS_VOICE_ID cleanly falls back to free test voice
    r_my_missing = c_key.post("/api/voice/speak", json={"text": "Summary ready.", "speaker": "host", "voice": "my_voice"})
    assert r_my_missing.status_code == 200
    assert r_my_missing.json()["mode"] == "browser"

    # Case C: Network offline -> falls back to free browser voice with tag-free text
    def offline_opener(_req, timeout=25.0):
        raise urllib.error.URLError("offline")

    app_off = create_app(db=db, env_path=env_file, voice_opener=offline_opener)
    c_off = TestClient(app_off)
    r_off = c_off.post("/api/voice/speak", json={
        "text": "One button left.",
        "speaker": "coach",
        "style": "big_brother",
    })
    assert r_off.status_code == 200
    d_off = r_off.json()
    assert d_off["mode"] == "browser"
    assert d_off["spoken_text"] == "One button left."
    assert "network" in d_off["reason"].lower()

    # Case D: Shared monthly limit enforced for coach too
    c_off.patch("/api/voice/settings", json={"monthly_limit": 10})
    r_lim = c_off.post("/api/voice/speak", json={
        "text": "This sentence is definitely longer than ten characters.",
        "speaker": "coach",
        "style": "dry_calm",
    })
    assert r_lim.status_code == 200
    d_lim = r_lim.json()
    assert d_lim["mode"] == "browser"
    assert "limit reached" in d_lim["reason"].lower()
    assert "[" not in d_lim["spoken_text"]
