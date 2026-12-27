"""Concurrency checks. Events control worker exits without relying on AI response times."""
import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.adapters import work_cancel
from app.db import Database
from app.jobs import Jobs
from app.main import create_app
from app.protocol import VALID_AGENTS
from app.runners import RunResult


class Workers:
    def __init__(self):
        self.started = {a: threading.Event() for a in VALID_AGENTS}
        self.release = {a: threading.Event() for a in VALID_AGENTS}
        self.cancel = {}
        self.prompts = {a: [] for a in VALID_AGENTS}

    def run(self, agent, prompt, **kwargs):
        self.prompts[agent].append(prompt)
        self.cancel[agent] = work_cancel.get()
        self.started[agent].set()
        if not self.release[agent].wait(12):
            raise TimeoutError("test worker timeout")
        return RunResult(ok=True, text=f"reply from {agent}", model="stub", session_id="test")


@pytest.fixture
def room(tmp_path):
    db = Database(tmp_path / "jobs.db")
    (tmp_path / "shared").mkdir()
    for name, builder in [("First", "claude"), ("Second", "gemini")]:
        db.create_project(name, str(tmp_path / "shared"), [], "test",
                          roles={"builder": builder, "checker_1": "none", "checker_2": "none"})
    workers = Workers()
    app = create_app(db=db, runner=workers)
    with ThreadPoolExecutor(5) as pool:
        try:
            yield db, workers, pool, TestClient(app), TestClient(app)
        finally:
            for event in workers.release.values():
                event.set()


base = "/api/projects/1"


def test_three_jobs_two_windows_stop_one_and_keep_its_seat_until_exit(room):
    db, workers, pool, first, second = room
    tasks = {}
    for agent in VALID_AGENTS:
        tasks[agent] = pool.submit(first.post, base + "/chat/stream",
                                   json={"target": agent, "text": "only-" + agent})
        assert workers.started[agent].wait(4)
    jobs = second.get(base).json()["jobs"]
    assert len(jobs) == 3
    stopping = pool.submit(second.post, base + "/stop?agent=gemini")
    assert workers.cancel["gemini"].wait(3)
    assert not stopping.done()
    assert second.post("/api/projects/2/chat", json={"text": "@gemini wait"}).status_code == 409
    for agent in ["gpt", "claude", "gemini"]:
        workers.release[agent].set()
        last = json.loads(tasks[agent].result(4).text.splitlines()[-1])
        assert last["stopped"] == (agent == "gemini")
        assert last["ok"] == (agent != "gemini")
    assert stopping.result(4).json()["stopped"]
    assert second.get("/api/jobs").json() == []
    messages = db.get_messages(1)[1:]
    assert [m["sender"] for m in messages[3:]] == ["gpt", "claude"]
    for answer in messages[3:]:
        q = db.get_message_by_id(1, answer["question_id"])
        assert q["content"] == "only-" + answer["sender"]
    for agent in VALID_AGENTS:
        assert second.post(base + "/chat", json={"text": "continue", "target": agent}).json()["ok"]
        history = str(workers.prompts[agent])
        assert "only-" + agent in history
        assert all("only-" + a not in history and "reply from " + a not in history
                   for a in VALID_AGENTS if a != agent)


def test_atomic_reservations_rename_and_restart(room):
    db, workers, pool, first, second = room
    db.update_project(1, role_checker_1="gemini")
    task = pool.submit(first.post, base + "/chat", json={"text": "@gemini find 5 venues"})
    assert workers.started["gemini"].wait(4)
    for path in ["/chat", "/chat/stream", "/fix"]:
        response = second.post(base + path, json={"text": "shared", "target": "all"})
        assert response.status_code == 409
        assert response.json()["detail"] == "Gemini is still working on 'find 5 venues'."
    assert len(db.get_messages(1)[1:]) == 1
    qid = db.get_messages(1)[1]["id"]
    title = second.patch(base + "/job-title", json={"question_id": qid, "title": "one two three four five six seven"})
    assert title.json()["title"] == "one two three four five six"
    assert second.get("/api/jobs").json()[0]["title"] == title.json()["title"]
    workers.release["claude"].set()
    assert second.post(base + "/chat", json={"text": "@claude unrelated"}).json()["ok"]
    restarted = TestClient(create_app(db=Database(db.path), runner=Workers()))
    state = restarted.get(base).json()
    assert state["jobs"] == [] and state["messages"][1]["job_title"] == title.json()["title"]
    workers.release["gemini"].set()
    assert task.result(4).json()["ok"]


def test_folder_exclusion_across_projects_with_different_builders(room):
    db, workers, pool, first, second = room
    task = pool.submit(first.post, base + "/fix")
    if not workers.started["claude"].wait(8):
        if task.done():
            pytest.fail(f"Fix returned before worker start: {task.result().text}")
        pytest.fail("Timed out waiting for the first builder")
    other = second.post("/api/projects/2/fix")
    assert other.status_code == 409 and "folder" in other.json()["detail"]
    assert [m["kind"] for m in db.get_messages(2)] == ["brief"]
    workers.release["claude"].set()
    task.result(5).raise_for_status()


def test_plan_claims_checker_or_nobody_and_stop_all_is_project_local(room):
    db, workers, pool, first, second = room
    db.update_project(1, role_checker_1="gpt")
    task = pool.submit(first.post, base + "/chat", json={"text": "@gpt occupied"})
    assert workers.started["gpt"].wait(4)
    other = pool.submit(second.post, "/api/projects/2/chat", json={"text": "@gemini separate"})
    assert workers.started["gemini"].wait(4)
    assert second.post(base + "/plan").status_code == 409
    free = pool.submit(second.post, base + "/chat", json={"text": "@claude free"})
    assert workers.started["claude"].wait(4)
    stopping = pool.submit(first.post, base + "/stop")
    for a in ["claude", "gpt"]:
        assert workers.cancel[a].wait(3)
        workers.release[a].set()
    assert not workers.cancel["gemini"].is_set()
    workers.release["gemini"].set()
    assert stopping.result(4).json()["stopped"]
    assert task.result(4).json()["stopped"] and free.result(4).json()["stopped"]
    assert other.result(4).json()["ok"]


def test_single_member_stop_does_not_cancel_siblings_in_same_question(room):
    db, workers, pool, first, second = room
    task = pool.submit(first.post, base + "/chat/stream", json={"text": "@all team"})
    assert all(started.wait(4) for started in workers.started.values())
    stopping = pool.submit(second.post, base + "/stop?agent=gpt")
    assert workers.cancel["gpt"].wait(3)
    workers.release["gpt"].set()
    assert stopping.result(4).json()["stopped"]
    for a in ["gemini", "claude"]:
        assert not workers.cancel[a].is_set()
        workers.release[a].set()
    task.result(5).raise_for_status()
    assert sorted(m["sender"] for m in db.get_messages(1)[1:]) == ["claude", "gemini", "zilla"]


def test_note_saved_during_turn_is_not_skipped_by_chat_cursor(room):
    db, workers, pool, first, second = room
    task = pool.submit(first.post, base + "/chat", json={"text": "@claude first"})
    assert workers.started["claude"].wait(4)
    second.post(base + "/chat", json={"text": "@note remember the blue lamp"}).raise_for_status()
    workers.release["claude"].set()
    assert task.result(4).json()["ok"]
    second.post(base + "/chat", json={"text": "@claude next"}).raise_for_status()
    assert "blue lamp" not in workers.prompts["claude"][0]
    assert "blue lamp" in workers.prompts["claude"][1]


@pytest.mark.parametrize("first,second", [("", "site"), ("site", ""), ("", "")])
def test_builds_never_share_a_folder_or_a_folder_inside_it(tmp_path, first, second):
    (tmp_path / "site").mkdir()
    (tmp_path / "site-two").mkdir()
    jobs = Jobs()
    project = lambda i, name: {"id": i, "folder": str(tmp_path / name), "brief": "test"}
    jobs.acquire(project(1, first), "fix", ["gpt"])
    with pytest.raises(HTTPException, match="409"):
        jobs.acquire(project(2, second), "fix", ["claude"])
    if first:
        jobs.acquire(project(3, "site-two"), "fix", ["claude"])
