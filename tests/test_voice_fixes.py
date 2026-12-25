from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.chat_files import collect_files
from app.db import Database
from app.main import create_app
from app.protocol import contains_secret_material
from app.voice import clean_text_for_speech, read_dotenv_voice_config


def test_underscore_secret_stays_out_of_chat_files_and_voice(tmp_path):
    sample = "avoid " + "sk_" + "a" * 32
    assert not contains_secret_material("The sk_test variable is fine.")
    assert contains_secret_material(sample)
    assert clean_text_for_speech(sample)[1]
    (tmp_path / "sample.txt").write_text(sample)
    with pytest.raises(ValueError, match="secret"):
        collect_files(tmp_path, "sample.txt")
    db = Database(tmp_path / "test.db")
    db.create_project("Demo", str(tmp_path), [], "test")
    client = TestClient(create_app(db=db, runner=object()))
    for route in ("chat", "chat/stream"):
        assert client.post(f"/api/projects/1/{route}", json={"text": sample}).status_code == 400
    assert all(sample not in m["content"] for m in db.get_messages(1))


@pytest.mark.parametrize("hidden", ["[laughs, softly]", "[whispers!]", "~~~js\nsecret\n~~~",
                                    "~~~\nsecret", "```python\nsecret"])
def test_speech_skips_directions_and_fences(hidden):
    assert clean_text_for_speech("Hello\n" + hidden)[0] == "Hello"


def test_bom_voice_settings(tmp_path: Path):
    settings = tmp_path / "fake.conf"
    settings.write_text("ELEVENLABS_VOICE_ID=demo", encoding="utf-8-sig")
    assert read_dotenv_voice_config(settings).voice_id == "demo"


def test_interrupted_audio_is_never_replayed(tmp_path):
    settings = tmp_path / "fake.conf"
    settings.write_text("ELEVENLABS_API_KEY=dummy\nELEVENLABS_VOICE_ID=demo")
    calls = []

    class Response:
        def __init__(self):
            self.parts = iter([b"part", OSError("disconnect")] if len(calls) == 1 else [b"complete"])

        def read(self, size):
            chunk = next(self.parts, b"")
            if isinstance(chunk, Exception):
                raise chunk
            return chunk

        def close(self):
            pass

    def fake_open(*args, **kwargs):
        calls.append(1)
        return Response()

    client = TestClient(create_app(db=Database(tmp_path / "demo.db"), runner=object(),
                                   env_path=settings, voice_opener=fake_open))
    with pytest.raises(OSError):
        client.post("/api/voice/speak", json={"text": "Hello"})
    assert client.post("/api/voice/speak", json={"text": "Hello"}).content == b"complete"
    assert len(calls) == 2
