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


def test_coach_and_host_voice_ids_stability_tags_refused_browser_voice_id_and_cache(tmp_path: Path) -> None:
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

    # 1. Browser sending voice_id is strictly refused (422), and bad speaker is refused (422)
    bad_vid = client.post("/api/voice/speak", json={
        "text": "Hello",
        "speaker": "coach",
        "voice_id": "attacker_voice_id",
    })
    assert bad_vid.status_code == 422
    assert len(calls) == 0

    bad_spk = client.post("/api/voice/speak", json={
        "text": "Hello",
        "speaker": "narrator",
    })
    assert bad_spk.status_code == 422
    assert len(calls) == 0

    # 2. Coach uses built-in DEFAULT_COACH_VOICE_ID, stability 0.5, and server-owned style tag
    r_coach_dry = client.post("/api/voice/speak", json={
        "text": "[calm] [whisper] Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "dry_calm",
    })
    assert r_coach_dry.status_code == 200
    assert r_coach_dry.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 1
    assert f"/{DEFAULT_COACH_VOICE_ID}/stream" in calls[0]["url"]
    assert calls[0]["body"]["voice_settings"]["stability"] == ELEVENLABS_STABILITY_COACH
    assert calls[0]["body"]["text"] == "[calm, dry, amused] Line 12 needs one bracket."
    # Tag must NEVER appear in X-Voice-Spoken-B64 ("What I read")
    spoken_dry = _decode_spoken_header(r_coach_dry)
    assert spoken_dry == "Line 12 needs one bracket."
    assert "[" not in spoken_dry

    # 3. Replay with exact same coach voice + style + text hits cache (no second call)
    r_coach_dry_replay = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "dry_calm",
    })
    assert r_coach_dry_replay.status_code == 200
    assert r_coach_dry_replay.headers["X-Voice-Cached"] == "1"
    assert r_coach_dry_replay.content == r_coach_dry.content
    assert len(calls) == 1

    # 4. Different coach style on same text misses cache and sends big_brother tag
    r_coach_bb = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "coach",
        "style": "big_brother",
    })
    assert r_coach_bb.status_code == 200
    assert r_coach_bb.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 2
    assert calls[1]["body"]["text"] == "[relaxed, teasing, quick] Line 12 needs one bracket."
    assert _decode_spoken_header(r_coach_bb) == "Line 12 needs one bracket."

    # 5. Host voice on the exact same text uses host voice ID, stability 1.0, and separate cache key
    r_host = client.post("/api/voice/speak", json={
        "text": "Line 12 needs one bracket.",
        "speaker": "host",
        "tone": "professional",
    })
    assert r_host.status_code == 200
    assert r_host.headers["X-Voice-Cached"] == "0"
    assert len(calls) == 3
    assert "/host_voice_xyz/stream" in calls[2]["url"]
    assert calls[2]["body"]["voice_settings"]["stability"] == ELEVENLABS_STABILITY_ROBUST

    # 6. Optional ELEVENLABS_COACH_VOICE_ID in .env overrides default coach voice ID and cache key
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
    assert len(calls) == 4
    assert "/custom_coach_999/stream" in calls[3]["url"]


def test_coach_works_without_host_voice_id_and_falls_back_when_no_key_or_offline_or_limit(tmp_path: Path) -> None:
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

    # Case B: Key present WITHOUT host voice ID -> coach still works via DEFAULT_COACH_VOICE_ID
    env_file.write_text("ELEVENLABS_API_KEY=sk_fake_only_key_123456\n", encoding="utf-8")
    st = client.get("/api/voice/status").json()
    assert st["configured"] is False
    assert st["coach_configured"] is True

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
