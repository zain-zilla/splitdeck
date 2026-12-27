"""The AI asks for a search by itself. No real AI, no real web."""
import json
import re

import pytest
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult
from app.auto_web import SIGN, hold_back, search_first, search_question, wanted_search
from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner

HOME = "http://127.0.0.1:8765"


@pytest.fixture
def room(tmp_path):
    chats, webs, says = [], [], {}

    class Worker:
        def __init__(self, agent, model, system, effort=""):
            self.agent, self.model, self.alive = agent, model, False

        def is_alive(self):
            return self.alive

        def start(self):
            self.alive = True

        def send_turn(self, prompt, *, on_delta=None, cancel_event=None, files=None):
            chats.append((self.agent, prompt))
            text = says.get(self.agent, "Just an answer.")
            for i in range(0, len(text), 3):
                on_delta and on_delta(text[i:i + 3])
            return ChatTurnResult(ok=True, text=text, model=self.model)

        def close(self):
            self.alive = False

        cancel_active = close

    class Adapter:
        is_fake = False

        def __init__(self, name):
            self.name = name

        def send(self, prompt, role, mode, **k):
            if role != "web":
                chats.append((self.name, prompt))
                return AdapterResult(ok=True, text=says.get(self.name, "Just an answer."), model="m")
            webs.append((self.name, re.search(r"Question: (.*)", prompt)[1], prompt))
            if says.get("web") == "broken":
                return AdapterResult(ok=False, text="", model="m", error="no net")
            return AdapterResult(ok=True, text="2026-12-01 Version 9 is out.\nhttps://example.org/v9", model="m")
    db = Database(tmp_path / "s.db")
    db.create_project("Show", str(tmp_path), [], "test")
    pool = ChatSessionPool(gpt_mode="codex", worker_factory=Worker, enable_reaper_thread=False)
    runner = CliAgentRunner(registry=AdapterRegistry(adapters={a: Adapter(a) for a in ("claude", "gemini", "gpt")}, gpt_mode="codex"))
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex", chat_pool=pool), base_url=HOME)

    def ask(text, target="claude", **more):
        r = client.post("/api/projects/1/chat/stream", json={"text": text, "target": target, "auto_web": True, **more})
        return [json.loads(line) for line in r.iter_lines()]
    yield db, says, chats, webs, ask, client
    pool.close_all()


def kinds(db):
    return [(m["sender"], m["kind"]) for m in db.get_messages(1)[1:]]


def test_normal_answer_costs_no_search(room):
    db, _, chats, webs, ask, _ = room
    events = ask("Give me an idea for a song")
    assert not webs and SIGN in chats[0][1] and "".join(e.get("delta", "") for e in events) == "Just an answer."
    assert kinds(db) == [("zilla", "chat"), ("claude", "chat")] and not any(e["type"] == "searching" for e in events)


@pytest.mark.parametrize("sign", ["NEED WEB: What is the newest Ableton Live version?", "**NEED WEB:** What is the newest Ableton Live version?",
                                  "Let me check.\nneed web: What is the newest Ableton Live version?"])
def test_the_ai_gets_its_search_and_i_see_one_answer(room, sign):
    db, says, _, webs, ask, _ = room
    says["claude"] = sign
    events = ask("Is there a new one?")
    assert [w[:2] for w in webs] == [("claude", "What is the newest Ableton Live version?")]
    assert next(e for e in events if e["type"] == "searching")["question"] == webs[0][1]
    assert not any("NEED" in e.get("delta", "").upper() for e in events)
    assert kinds(db) == [("zilla", "chat"), ("claude", "web")]
    reply = next(e for e in events if e["type"] == "agent_reply")["message"]
    assert reply["sources"][0]["url"] == "https://example.org/v9" and not any("NEED WEB" in m["content"] for m in db.get_messages(1))


def test_clear_cases_search_at_once(room):
    _, _, chats, webs, ask, _ = room
    ask("What is the latest news about Quest 3")
    assert not chats and webs[0][1] == "What is the latest news about Quest 3"


@pytest.mark.parametrize("text,first", [
    ("Search the web for looper pedals under 100 dollars", True), ("What is today's weather in Da Nang", True), ("current price of a Quest 3", True),
    ("Search the web for that", False), ("What is the latest version of it", False), ("the latest news about my brother", False),
    ("Check my code", False), ("How do I search a list in Python", False), ("Write a song", False)])
def test_which_ones_are_clear(text, first):
    assert search_first(text) is first


def test_what_the_ai_saw_in_my_files_never_goes_to_the_web(room):
    db, says, _, webs, ask, client = room
    key = client.get("/").text.split('splitdeck-code-token" content="')[1].split('"')[0]
    f = client.post("/api/projects/1/shared", content=b"Mara owes 700", headers={"Origin": HOME, "X-SplitDeck-Code-Token": key, "X-File-Name": "a.txt"}).json()["id"]
    says["claude"] = "NEED WEB: Mara owes 700"
    events = ask("Read this", files=[f])
    assert not webs and not any(e["type"] == "searching" for e in events)
    ask("Which bank is best?")
    assert [w[1] for w in webs] == ["Which bank is best?"] and "700" not in webs[0][2]


def test_other_ways_my_files_were_seen():
    talk = {"kind": "chat", "content": "x"}
    assert search_question("asked", "own", [talk]) == "asked"
    for seen in ({**talk, "files": [{"name": "a"}]}, {**talk, "model": "web-files"}, {"kind": "notice", "content": "Shared with GPT: a.md"}):
        assert search_question("asked", "own", [seen, talk]) == "own"
    assert search_question("sk-ant-api03-" + "a1B2" * 24, "own", [talk]) == "own"


def test_off_in_live_mode_with_files_and_without_the_switch(room):
    _, says, chats, webs, ask, _ = room
    says["claude"] = "Fine."
    ask("Latest news about looping", spoken=True)
    ask("Latest news about looping", auto_web=False)
    assert not webs and not any("SplitDeck can search" in p for _, p in chats)


@pytest.mark.parametrize("how", ["spoken", "file"])
def test_the_sign_is_never_shown_or_spoken_where_no_search_is_possible(room, how):
    db, says, chats, webs, ask, client = room
    says["claude"] = "NEED WEB: secret words"
    more = {"spoken": True}
    if how == "file":
        key = client.get("/").text.split('splitdeck-code-token" content="')[1].split('"')[0]
        more = {"files": [client.post("/api/projects/1/shared", content=b"x", headers={"Origin": HOME, "X-SplitDeck-Code-Token": key, "X-File-Name": "a.txt"}).json()["id"]]}
    events = ask("What is new?", **more)
    assert not webs and "No web search is possible" in chats[0][1] and not any(e["type"] == "agent_delta" for e in events)
    assert db.get_messages(1)[-1]["content"].startswith("I would have to search the web")


def test_after_a_web_answer_the_next_question_can_search_again(room):
    db, says, chats, webs, ask, _ = room
    ask("What is the latest news about Quest 3")
    says["claude"] = "NEED WEB: Quest 3 price in Vietnam"
    ask("And how much there?")
    assert len(webs) == 2 and webs[1][1] == "Quest 3 price in Vietnam" and kinds(db)[-1] == ("claude", "web")


def test_same_question_only_the_one_that_needs_it_searches(room):
    db, says, chats, webs, ask, _ = room
    says["gpt"] = "NEED WEB: Ableton Live version"
    events = ask("Is there a new one?", "all")
    assert [w[0] for w in webs] == ["gpt"] and [e["agent"] for e in events if e["type"] == "searching"] == ["gpt"]
    summary = [m for m in db.get_messages(1) if m["kind"] == "speaker_summary"]
    assert len(summary) == 1 and summary[0]["model"] == "web-recap"
    assert not any("Version 9" in p for _, p in chats)        # no page text to another AI


def test_failed_search_is_an_honest_error(room):
    db, says, _, _, ask, _ = room
    says.update(claude="NEED WEB: x y", web="broken")
    ask("Is there a new one?")
    assert kinds(db)[-1] == ("system", "error")


def test_sign_reader():
    assert wanted_search("Just talk about NEED WEB: here") == "" and wanted_search("NEED WEB:") == ""
    out = []
    show = hold_back(out.append)
    for part in ("Ne", "ed", " more", " bass"):
        show(part)
    assert "".join(out) == "Need more bass"
    out.clear()
    show = hold_back(out.append)
    for part in ("**NE", "ED W", "EB: a", " b"):
        show(part)
    assert out == [] and hold_back(None) is None
