"""Live mode without a real microphone, speech model, AI or voice service."""
import io
import json
import subprocess
import sys
import threading
import time
import urllib.error
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.db import Database
from app.ears import MAX_BYTES, SPOKEN_NOTE, Ears
from app.main import create_app
from app.runners import RunResult

FAKE = Path(__file__).with_name("fake_ears.py")


def fake_ears(mode="ok", **limits):
    return Ears(lambda: [sys.executable, str(FAKE), mode], **limits)


@pytest.fixture
def ears():
    made = []

    def make(mode="ok", **limits):
        made.append(fake_ears(mode, **limits))
        return made[-1]
    yield make
    for e in made:
        e.close()


def gone(proc, seconds=4):
    end = time.monotonic() + seconds
    while proc.poll() is None and time.monotonic() < end:
        time.sleep(.02)
    return proc.poll() is not None


def test_hears_twice_with_one_helper_and_passes_my_words(ears):
    e = ears()
    assert e.open() == "loading"
    assert e.hear(b"text:Hello there") == {"status": "ok", "text": "Hello there", "ms": 5}
    proc = e.proc
    assert e.hear(b"words", "Mara, Da Nang")["text"] == "Mara, Da Nang"
    assert e.hear(b"nothing") == {"status": "nothing"}
    assert e.proc is proc and e.state == "ready"
    e.close()
    assert gone(proc) and e.state == "off"


def test_first_recording_waits_until_the_model_is_loaded(ears):
    assert ears("slow").hear(b"text:Early")["text"] == "Early"


@pytest.mark.parametrize("mode,status", [("full", "full"), ("crash_at_start", "failed")])
def test_problem_at_the_start_is_a_clear_answer(ears, mode, status):
    assert ears(mode).hear(b"x")["status"] == status


def test_not_set_up_never_starts_a_program():
    e = Ears(lambda: None)
    assert e.open() == "not_set_up" and e.hear(b"x") == {"status": "not_set_up"} and e.proc is None
    e.close()


def test_missing_program_is_not_a_crash():
    e = Ears(lambda: ["/no/such/python"])
    assert e.hear(b"x") == {"status": "not_set_up"}
    e.close()


def test_crash_and_hang_are_followed_by_a_fresh_helper(ears):
    e = ears(hear_sec=1)
    assert e.hear(b"crash") == {"status": "failed"}
    assert e.hear(b"text:Again")["text"] == "Again"
    proc = e.proc
    assert e.hear(b"hang") == {"status": "failed"} and gone(proc)
    assert e.hear(b"text:Back")["text"] == "Back"


def test_a_model_that_never_loads_is_given_up(ears):
    e = ears("never", start_sec=.5)
    e.open()
    proc = e.proc
    assert e.hear(b"x") == {"status": "failed"} and gone(proc)


def test_one_recording_at_a_time(ears):
    e = ears(hear_sec=2)
    e.hear(b"text:warm")
    t = threading.Thread(target=e.hear, args=(b"hang",))
    t.start()
    time.sleep(.2)
    assert e.hear(b"text:second") == {"status": "busy"}
    t.join()


def test_quiet_helper_ends_and_frees_the_graphics_card(ears):
    e = ears(idle_sec=.5)
    e.hear(b"text:x")
    assert gone(e.proc) and e.state == "off"


def test_helper_ends_when_splitdeck_is_gone():
    proc = subprocess.Popen([sys.executable, str(FAKE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    proc.stdout.readline()
    proc.stdin.close()
    assert gone(proc)


def test_helper_gets_no_keys(ears, monkeypatch):
    monkeypatch.setenv("ELEVENLABS_API_KEY", "dummy")
    monkeypatch.setenv("OPENAI_API_KEY", "dummy")
    assert ears().hear(b"env") == {"status": "ok", "text": "", "ms": 1}


class Runner:
    def __init__(self):
        self.seen = []

    def run(self, agent, prompt, **kwargs):
        self.seen.append((agent, prompt, kwargs))
        return RunResult(ok=True, text="A looper repeats what you play.", model="stub", session_id="t")


@pytest.fixture
def room(tmp_path, ears):
    db = Database(tmp_path / "live.db")
    db.create_project("Show", str(tmp_path), [], "test")
    runner, e = Runner(), ears()
    client = TestClient(create_app(db=db, runner=runner, ears=e), base_url="http://127.0.0.1:8765")
    page = client.get("/").text
    key = page.split('splitdeck-code-token" content="')[1].split('"')[0]
    yield db, runner, client, {"Origin": "http://127.0.0.1:8765", "X-SplitDeck-Code-Token": key}, e


PATHS = ["/api/live/open", "/api/live/status", "/api/live/hear", "/api/live/close"]


@pytest.mark.parametrize("path", PATHS)
def test_only_the_own_page_reaches_the_microphone_part(room, path):
    _, _, client, own, e = room
    for bad in ({}, {**own, "Origin": "https://evil.example"}, {**own, "Origin": "null"},
                {**own, "X-SplitDeck-Code-Token": "wrong"}, {"Origin": own["Origin"]}):
        assert client.post(path, headers=bad, content=b"x").status_code == 403
    assert e.proc is None
    assert client.get(path, headers=own).status_code == 405


def test_hear_over_the_web_address(room):
    _, _, client, own, e = room
    assert client.post("/api/live/open", headers=own).json()["status"] in ("loading", "ready")
    assert client.post("/api/live/hear", headers={**own, "X-Live-Words": "Da%20Nang%0AMara"}, content=b"words").json()["text"] == "Da Nang Mara"
    assert client.post("/api/live/hear", headers=own, content=b"").json() == {"status": "nothing"}
    assert client.post("/api/live/hear", headers=own, content=b"x" * (MAX_BYTES + 1)).status_code == 413
    assert client.post("/api/live/close", headers=own).json() == {"status": "off"} and e.proc is None


def chat(client, text, **more):
    return client.post("/api/projects/1/chat/stream", json={"text": text, "target": "gpt", "spoken": True, **more})


def test_spoken_question_is_short_quick_and_without_files_or_web(room):
    db, runner, client, _, _ = room
    assert chat(client, "What does budget.md say about my looper", web=True, use_tools=True).status_code == 200
    (agent, prompt, how), = runner.seen
    assert agent == "gpt" and SPOKEN_NOTE.strip() in prompt and how.get("allow_edits") is False
    answer = db.get_messages(1)[-1]
    assert answer["sender"] == "gpt" and answer["kind"] == "chat" and answer["auto_info"]["label"] == "Low, spoken"
    client.post("/api/projects/1/chat/stream", json={"text": "Typed", "target": "gpt"})
    assert SPOKEN_NOTE.strip() not in runner.seen[-1][1]


def test_risky_words_are_still_thought_about(room):
    db, _, client, _, _ = room
    chat(client, "Should I delete the old database?")
    assert db.get_messages(1)[-1]["auto_info"]["level"] == "high"


def test_live_mode_talks_to_one_ai(room):
    _, runner, client, _, _ = room
    assert chat(client, "Hello", target="all").status_code == 400
    assert not runner.seen


@pytest.mark.parametrize("words", ["Approve.", "Yes, run it.", "Delete the project.", "Merge it and pay."])
def test_my_voice_can_never_approve_or_change_anything(room, words):
    db, runner, client, _, _ = room
    ap = db.create_approval(1, "plan", "Please approve", "")
    before = db.get_project(1)
    chat(client, words)
    assert [a["status"] for a in db.list_approvals(1) if a["id"] == ap["id"]] == ["pending"]
    assert db.get_project(1)["stage"] == before["stage"]
    assert all(how.get("allow_edits") is False for _, _, how in runner.seen)


@pytest.mark.parametrize("refused", [False, True])
def test_live_mode_uses_the_quick_voice_and_falls_back_once(tmp_path, refused):
    models = []

    class Sound:
        parts = [b"mp3"]

        def read(self, _size=-1):
            return self.parts.pop(0) if self.parts else b""

        def close(self):
            pass

    def opener(req, timeout=25.0):
        model = json.loads(req.data)["model_id"]
        models.append(model)
        if refused and model.endswith("turbo"):
            raise urllib.error.HTTPError(req.full_url, 400, "no", {}, io.BytesIO(b"{}"))
        sound = Sound()
        sound.parts = [b"mp3"]
        return sound

    env = tmp_path / "voice.txt"
    env.write_text("ELEVENLABS_API_KEY=sk_fake_live_key_123456\n")
    client = TestClient(create_app(db=Database(tmp_path / "v.db"), runner=Runner(), voice_opener=opener, env_path=env, ears=Ears(lambda: None)))
    say = lambda text, **more: client.post("/api/voice/speak", json={"text": text, **more})
    assert "audio" in say("Hello one.", fast=True).headers["content-type"]
    assert "audio" in say("Hello two.", fast=True).headers["content-type"]
    say("Hello three.")
    assert models == (["eleven_v4_turbo", "eleven_v4", "eleven_v4", "eleven_v4"] if refused else ["eleven_v4_turbo", "eleven_v4_turbo", "eleven_v4"])
