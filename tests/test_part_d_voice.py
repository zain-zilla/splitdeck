from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from typing import Any
import urllib.error

from fastapi.testclient import TestClient

from app.adapters import sanitized_subprocess_env
from app.db import Database
from app.main import APP_ROOT, create_app
from app.voice import (
    DEFAULT_ELEVENLABS_MODEL_ID,
    ELEVENLABS_OUTPUT_FORMAT,
    ELEVENLABS_SIMILARITY_BOOST,
    ELEVENLABS_STABILITY_ROBUST,
    MAX_SPEECH_CHARS,
    clean_text_for_speech,
)


class FakeAudioResponse:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self.closed = False

    def read(self, _size: int = -1) -> bytes:
        return self._chunks.pop(0) if self._chunks else b""

    def close(self) -> None:
        self.closed = True


def test_env_gitignore_example_and_subprocess_key_stripping(monkeypatch) -> None:
    gitignore = (APP_ROOT / ".gitignore").read_text(encoding="utf-8")
    assert any(line.strip() == ".env" for line in gitignore.splitlines()), ".env must be in .gitignore"

    example = (APP_ROOT / ".env.example").read_text(encoding="utf-8")
    assert "ELEVENLABS_API_KEY=" in example
    assert "ELEVENLABS_VOICE_ID=" in example
    assert "ELEVENLABS_MODEL_ID=" in example
    # Values in .env.example must all be empty
    for line in example.splitlines():
        s = line.strip()
        if s and not s.startswith("#") and "=" in s:
            _, v = s.split("=", 1)
            assert v.strip() == ""

    monkeypatch.setenv("ELEVENLABS_API_KEY", "sk_fake_test_secret_1234567890")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-fake-openai-1234567890")
    clean_env = sanitized_subprocess_env()
    assert "ELEVENLABS_API_KEY" not in clean_env
    assert "OPENAI_API_KEY" not in clean_env


def test_clean_text_for_speech_strips_code_links_tables_tags_blocks_secrets_and_caps_900() -> None:
    messy = """
# Summary [calm] [whisper] [SERIOUS] [evil_tag]

Check **this plan** with [the docs](https://example.com/secret) and https://example.org/raw.
Here is `inline_code()` and a code block:
```python
print("do not read code")
```

| Col A | Col B |
| --- | --- |
| cell1 | cell2 |

> [upbeat] Ready to ship!
"""
    cleaned, blocked, reason = clean_text_for_speech(messy)
    assert not blocked and not reason
    assert "[calm]" in cleaned
    assert "[serious]" in cleaned
    assert "[upbeat]" in cleaned
    assert "[whisper]" not in cleaned
    assert "[evil_tag]" not in cleaned
    assert "do not read code" not in cleaned
    assert "inline_code" not in cleaned
    assert "https://" not in cleaned
    assert "the docs" in cleaned
    assert "cell1" not in cleaned
    assert "**" not in cleaned
    assert "#" not in cleaned

    # Secret material is strictly blocked
    for secret_sample in [
        "Use key sk-abcdefghijklmnopqrstuvwxyz1234567890",
        "ELEVENLABS_API_KEY=sk_1234567890abcdefghij",
        "-----BEGIN PRIVATE KEY-----\nabc",
    ]:
        c, blk, rsn = clean_text_for_speech(secret_sample)
        assert blk is True and c == "" and "secret" in rsn.lower()

    # Cap at 900 chars at clean sentence boundary + "The rest is on screen."
    long_text = " ".join(f"Sentence number {i} is short and clear." for i in range(60))
    assert len(long_text) > 1200
    capped, blk2, _ = clean_text_for_speech(long_text)
    assert not blk2
    assert len(capped) <= MAX_SPEECH_CHARS
    assert capped.endswith(". The rest is on screen.")


def test_voice_reads_dotenv_fresh_streams_eleven_v4_caches_replay_and_enforces_limit(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    env_file = tmp_path / ".env"
    secret_key = "sk_fake_never_leak_999888777666"
    voice_id = "voice_test_abc"

    calls: list[dict[str, Any]] = []

    def fake_opener(req, timeout=25.0):
        payload = json.loads(req.data.decode("utf-8"))
        calls.append({"url": req.full_url, "headers": dict(req.header_items()), "body": payload})
        return FakeAudioResponse([b"ID3-chunk-1-", b"chunk-2"])

    app = create_app(db=db, env_path=env_file, voice_opener=fake_opener)
    client = TestClient(app)

    # 1. No .env yet -> not configured, falls back cleanly to free browser voice, never calls ElevenLabs
    st0 = client.get("/api/voice/status").json()
    assert st0["configured"] is False
    assert st0["model_id"] == DEFAULT_ELEVENLABS_MODEL_ID == "eleven_v4"
    assert st0["monthly_limit"] == 20_000

    r_no_key = client.post("/api/voice/speak", json={"text": "Hello team."})
    assert r_no_key.status_code == 200
    body_no_key = r_no_key.json()
    assert body_no_key["mode"] == "browser"
    assert body_no_key["spoken_text"] == "[calm] Hello team."
    assert len(calls) == 0

    # 2. Write .env WITHOUT restarting server -> picked up immediately!
    env_file.write_text(
        f"ELEVENLABS_API_KEY={secret_key}\nELEVENLABS_VOICE_ID={voice_id}\n",
        encoding="utf-8",
    )
    st1 = client.get("/api/voice/status").json()
    assert st1["configured"] is True
    assert secret_key not in json.dumps(st1)
    assert voice_id not in json.dumps(st1)

    # 3. Speak with My voice streams MP3 using eleven_v4 + Robust stability 1.0 + 75% similarity + mp3_44100_128
    r1 = client.post("/api/voice/speak", json={"text": "[calm] Hello team. Ready to go.", "voice": "my_voice"})
    assert r1.status_code == 200
    assert r1.headers["content-type"].startswith("audio/mpeg")
    assert r1.content == b"ID3-chunk-1-chunk-2"
    assert r1.headers["x-voice-cached"] == "0"
    spoken_decoded = base64.b64decode(r1.headers["x-voice-spoken-b64"]).decode("utf-8")
    assert spoken_decoded == "[calm] Hello team. Ready to go."
    assert len(calls) == 1
    assert f"/v1/text-to-speech/{voice_id}/stream?output_format={ELEVENLABS_OUTPUT_FORMAT}" in calls[0]["url"]
    assert calls[0]["body"]["model_id"] == "eleven_v4"
    assert calls[0]["body"]["voice_settings"]["stability"] == ELEVENLABS_STABILITY_ROBUST == 1.0
    assert calls[0]["body"]["voice_settings"]["similarity_boost"] == ELEVENLABS_SIMILARITY_BOOST == 0.75
    used_after_1 = int(r1.headers["x-voice-chars-used"])
    assert used_after_1 == len(spoken_decoded)

    # 4. Replay exact same text -> served from cache, 0 extra ElevenLabs calls, 0 extra chars charged!
    r2 = client.post("/api/voice/speak", json={"text": "[calm] Hello team. Ready to go.", "voice": "my_voice"})
    assert r2.status_code == 200
    assert r2.content == b"ID3-chunk-1-chunk-2"
    assert r2.headers["x-voice-cached"] == "1"
    assert len(calls) == 1
    assert int(r2.headers["x-voice-chars-used"]) == used_after_1

    # 5. Secret text is blocked with 400 and NEVER sent to ElevenLabs
    r_sec = client.post("/api/voice/speak", json={"text": "Here is OPENAI_API_KEY=sk-12345678901234567890123456"})
    assert r_sec.status_code == 400
    assert r_sec.json()["mode"] == "blocked"
    assert len(calls) == 1

    # 6. Lower monthly limit -> next new text hits cost guard and falls back to browser voice!
    st_lim = client.patch("/api/voice/settings", json={"monthly_limit": used_after_1 + 5}).json()
    assert st_lim["monthly_limit"] == used_after_1 + 5
    r_over = client.post("/api/voice/speak", json={"text": "This new message exceeds the monthly limit."})
    assert r_over.status_code == 200
    assert r_over.json()["mode"] == "browser"
    assert "limit reached" in r_over.json()["reason"].lower()
    assert len(calls) == 1


def test_professional_voice_cleanup_and_friendly_original():
    original = "[upbeat] Done!! 🚀 Ready?! 👍🏽 Let's go! 👩‍💻"
    assert clean_text_for_speech(original, tone="professional")[0] == "[calm] Done. Ready? Let's go."
    assert clean_text_for_speech(original, tone="friendly")[0] == original
    for tag in ("[calm]", "[serious]"):
        assert clean_text_for_speech(f"{tag} Yes!", tone="professional")[0] == f"{tag} Yes."
    assert clean_text_for_speech("[upbeat] 🎉", tone="professional")[0] == ""
    assert len(clean_text_for_speech("Word! " * 500, tone="professional")[0]) <= MAX_SPEECH_CHARS


def test_voice_replay_is_separate_per_tone(tmp_path):
    config = tmp_path / "fake.conf"
    config.write_text("ELEVENLABS_API_KEY=dummy\nELEVENLABS_VOICE_ID=demo")
    calls = []

    def fake_open(req, **kwargs):
        calls.append(json.loads(req.data)["text"])
        return FakeAudioResponse([b"audio"])

    client = TestClient(create_app(db=Database(tmp_path / "db"), runner=object(),
                                   env_path=config, voice_opener=fake_open))
    for text in ("[upbeat] Hi!!", "[serious] Same."):
        for tone, cached in [("professional", "0"), ("friendly", "0"), ("friendly", "1")]:
            res = client.post("/api/voice/speak", json={"text": text, "tone": tone})
            assert res.headers["x-voice-cached"] == cached
    assert calls == ["[calm] Hi.", "[upbeat] Hi!!", "[serious] Same.", "[serious] Same."]


def test_voice_handles_wrong_key_and_network_error_without_leaking_key(tmp_path: Path) -> None:
    db = Database(tmp_path / "splitdeck.db")
    env_file = tmp_path / ".env"
    secret_key = "sk_super_secret_key_should_never_appear"
    env_file.write_text(f"ELEVENLABS_API_KEY={secret_key}\nELEVENLABS_VOICE_ID=v1\n", encoding="utf-8")

    # Wrong key (HTTP 401)
    def fail_401(req, timeout=25.0):
        raise urllib.error.HTTPError(req.full_url, 401, f"Unauthorized for {secret_key}", {}, io.BytesIO(b""))

    client_401 = TestClient(create_app(db=db, env_path=env_file, voice_opener=fail_401))
    r1 = client_401.post("/api/voice/speak", json={"text": "Testing bad key."})
    assert r1.status_code == 200
    d1 = r1.json()
    assert d1["mode"] == "browser"
    assert "rejected" in d1["reason"].lower()
    assert secret_key not in json.dumps(d1)

    # Network error
    def fail_net(req, timeout=25.0):
        raise urllib.error.URLError(f"connection refused with {secret_key}")

    client_net = TestClient(create_app(db=db, env_path=env_file, voice_opener=fail_net))
    r2 = client_net.post("/api/voice/speak", json={"text": "Testing offline."})
    assert r2.status_code == 200
    d2 = r2.json()
    assert d2["mode"] == "browser"
    assert "network" in d2["reason"].lower()
    assert secret_key not in json.dumps(d2)
