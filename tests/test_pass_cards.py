import json

import pytest
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from app.pass_cards import END, START, parse, visible_stream
from app.runners import RunResult

TASK = dict(to="gpt", title="Review", text="Check the menu", strength="high")
BLOCK = START + json.dumps(TASK) + END
BASE = "/api/projects/1"


@pytest.mark.parametrize("block", [
    START + "broken", BLOCK * 2, BLOCK.replace("Review", "a"*30001),
    BLOCK.replace("gpt", "other"), BLOCK.replace("gpt", "claude"),
    chr(96)*3 + "\n" + BLOCK + "\n" + chr(96)*3, BLOCK + " extra",
    BLOCK.replace("high", "free"), BLOCK.replace("Check", "sk-" + "x"*30),
    BLOCK.replace("Review", "\\ud800"),
])
def test_invalid(block):
    assert not parse("Hi\n" + block, "claude", "", True)[1]


def test_stream():
    for size in range(1, len(BLOCK)):
        output = []
        emit = visible_stream(output.append)
        raw = "Look [here].\n" + BLOCK
        for i in range(0, len(raw), size):
            emit(raw[i:i+size])
        assert "".join(output) == "Look [here].\n"


class Fake:
    def __init__(self):
        self.calls = []

    def run(self, **kw):
        self.calls.append(kw)
        return RunResult(True, "Ready.\n" + BLOCK, "stub")


@pytest.fixture
def room(tmp_path):
    db = Database(tmp_path / "test.db")
    for name in ("Kitchen", "Music"):
        db.create_project(name, str(tmp_path), [], "Private brief")
    fake = Fake()
    with TestClient(create_app(db=db, runner=fake)) as client:
        yield client, fake, db


@pytest.mark.parametrize("options", [{}, {"web": True}, {"use_tools": True}])
def test_suggestion(room, options):
    client, fake, db = room
    response = client.post(BASE + "/chat", json=dict(target="claude", text="Hello", **options))
    state = response.json()["state"]
    assert START not in response.text
    assert START not in db.get_messages(1)[-1]["content"]
    assert bool(state["job_cards"]) == (not options)
    if not options:
        assert state["job_cards"][0]["text"] == TASK["text"]
        with TestClient(create_app(db=db, runner=fake)) as restarted:
            assert restarted.get(BASE).json()["job_cards"] == state["job_cards"]
    assert len(fake.calls) == 1


def test_request_and_split():
    assert parse("Do this", "claude", "Give this to GPT", True)[1][0].to == "gpt"
    assert len(parse("OK", "claude", "Split it", True)[1]) == 3
    assert not parse("Hi\n" + BLOCK, "claude", "give this to gpt", False)[1]


@pytest.mark.parametrize("attached", [True, False])
def test_spoken_and_attached_blocks(tmp_path, attached):
    from app.chat_sessions import ChatSessionPool, ChatTurnResult

    class Worker:
        def __init__(self, agent, model, system, effort=""):
            self.agent, self.model, self.alive = agent, model, False

        def start(self):
            self.alive = True

        def is_alive(self):
            return self.alive

        def close(self):
            self.alive = False

        def send_turn(self, prompt, *, on_delta, **kwargs):
            for char in "Ready.\n" + BLOCK:
                on_delta(char)
            return ChatTurnResult(ok=True, text="Ready.\n" + BLOCK, model=self.model)

    db = Database(tmp_path / "speech.db")
    db.create_project("Show", str(tmp_path), [], "test")
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=Worker, enable_reaper_thread=False)
    home = "http://127.0.0.1:8765"
    with TestClient(create_app(db=db, runner=Fake(), chat_pool=pool), base_url=home) as c:
        files = []
        if attached:
            key = c.get("/").text.split('splitdeck-code-token" content="')[1].split('"')[0]
            r = c.post(BASE + "/shared", content=b"Task", headers={
                "Origin": home, "X-SplitDeck-Code-Token": key, "X-File-Name": "menu.txt"})
            files = [r.json()["id"]]
        r = c.post(BASE + "/chat/stream", json=dict(target="claude", text="Give this to GPT",
                                                   files=files, spoken=not attached))
        events = [json.loads(line) for line in r.text.splitlines()]
        deltas = "".join(e["delta"] for e in events if e["type"] == "agent_delta")
        assert deltas.strip() == "Ready."
        assert START not in r.text
        assert bool(events[-1]["state"]["job_cards"]) != attached


def proposal(client):
    state = client.post(BASE + "/chat", json={"text":"please help", "target":"claude"}).json()["state"]
    return state["job_cards"][-1]


def await_cards(c, condition):
    import time
    for _ in range(120):
        cards = c.get(BASE).json()["job_cards"]
        if condition(cards):
            return cards
        time.sleep(.04)
    raise AssertionError(cards)


def test_dispatch_once_and_return(room):
    from concurrent.futures import ThreadPoolExecutor
    c, fake, db = room
    card = proposal(c)
    path = BASE + "/cards/" + str(card["id"])
    assert c.post(path.replace("projects/1", "projects/2") + "/start").status_code == 404
    assert c.patch(path, json={**TASK, "to": "claude"}).status_code == 400
    assert c.patch(path, json={**TASK, "text": "Only this job"}).is_success
    with ThreadPoolExecutor(2) as pool:
        codes = list(pool.map(lambda _: c.post(path + "/start").status_code, range(2)))
    assert sorted(codes) == [200, 409]
    done, = await_cards(c, lambda a: a[0]["status"] == "done")
    assert len(fake.calls) == 2
    call = fake.calls[-1]
    assert call["prompt"] == "Only this job" and not call["allow_edits"]
    assert call["extra_dirs"] == [] and not call["session_id"]
    msg = db.get_message_by_id(1, done["result"])
    assert msg["content"] == "Ready." and msg["audience"] == "gpt" and msg["strength"] == "high"
    assert c.post(path + "/return").is_success
    assert c.post(path + "/return").status_code == 409
    back = c.get(BASE).json()["job_cards"][-1]
    assert back["receiver"] == "claude" and back["status"] == "open"
    assert len(fake.calls) == 2


def test_split_and_manual(room):
    c, fake, db = room
    msg = db.add_message(1, "gemini", "Our goal", kind="web")
    path = BASE + "/cards/"
    ids = c.post(path + "draft/" + str(msg["id"]) + "?split=true").json()
    assert len(ids) == 3 and not fake.calls
    assert c.post(path + str(ids[0]) + "/start?batch=true").is_success
    assert c.post(path + str(ids[1]) + "/start?batch=true").status_code == 409
    cards = await_cards(c, lambda a: all(card["status"] == "done" for card in a))
    assert len(cards) == 3 and {i["agent"] for i in fake.calls} == {"claude", "gemini", "gpt"}
    manual, = c.post(path + "draft/" + str(msg["id"])).json()
    assert c.post(path + str(manual) + "/dismiss").is_success
    assert c.post(path + str(manual) + "/start").status_code == 409


@pytest.mark.parametrize("action", ["stop", "withdraw", "finish"])
def test_busy_lane(room, action):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from app.adapters import work_cancel
    c, fake, db = room
    card = proposal(c)
    path = BASE + "/cards/"
    first = path + str(card["id"])
    other, = c.post(path + "draft/" + str(card["message"])).json()
    started, release = Event(), Event()
    original = fake.run

    def busy(**kw):
        if "stay busy" in kw["prompt"]:
            started.set()
            for _ in range(250):
                if release.wait(.02) or work_cancel.get().is_set():
                    break
        return original(**kw)
    fake.run = busy
    with ThreadPoolExecutor(1) as pool:
        task = pool.submit(c.post, BASE + "/chat", json={"text":"stay busy", "target":"gpt"})
        try:
            assert started.wait(4)
            assert c.post(first + "/start").is_success
            assert c.post(path + str(other) + "/start").status_code == 409
            assert c.get(BASE).json()["job_cards"][0]["status"] == "waiting"
            if action == "stop":
                assert c.post(BASE + "/stop?agent=gpt").is_success
            if action == "withdraw":
                assert c.post(first + "/dismiss").is_success
        finally:
            release.set()
        task.result(8)
    status = "done" if action == "finish" else "open"
    await_cards(c, lambda a: a[0]["status"] == status)
    assert sum(call["prompt"] == TASK["text"] for call in fake.calls) == int(action == "finish")
