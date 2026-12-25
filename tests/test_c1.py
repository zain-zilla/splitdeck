import io
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app import chat_sessions as sessions
from app.adapters import AdapterRegistry
from app.db import Database
from app.main import create_app
from app.protocol import build_delta_prompt
from app.runners import CliAgentRunner
from test_speed_workflows import RecordingWorker, RecordingOneShotAdapter


@pytest.fixture
def room(tmp_path):
    workers = []
    def factory(agent, model, system):
        worker = RecordingWorker(agent, model)
        workers.append(worker)
        return worker

    pool = sessions.ChatSessionPool(worker_factory=factory, enable_reaper_thread=False)
    adapters = {a: RecordingOneShotAdapter(a) for a in ("gpt", "claude", "gemini")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    db = Database(tmp_path / "test.db")
    with TestClient(create_app(db=db, runner=runner, chat_pool=pool, gpt_mode="codex")) as client:
        project = client.post("/api/projects", json={"folder": str(tmp_path / "demo"),
            "brief":"test", "name":"demo", "speaker":"claude"}).json()
        yield client, db, adapters, workers, project


def test_tools_recap_both_directions(room):
    client, db, adapters, workers, _ = room
    def chat(text, tools=False):
        assert client.post("/api/projects/1/chat", json={"target":"gpt", "text":text, "use_tools":tools}).json()["ok"]
    chat("earlier question")
    db.set_agent_state(1, "gpt", chat_session_id="ephemeral")
    adapter = adapters["gpt"]
    adapter.send = Mock(wraps=adapter.send)
    chat("inspect sample", True)
    chat("what did you find?")
    assert not adapter.send.call_args.kwargs["session_id"]
    assert "earlier question" in adapter.calls[-1]["prompt"]
    assert "inspect sample" in workers[-1].prompts[-1]
    assert "GPT one-shot reply" in workers[-1].prompts[-1]


@pytest.mark.parametrize("phase,other", [("chat","plan"), ("plan","chat")])
def test_cross_session_delta(room, phase, other):
    project = room[-1]
    messages = [dict(id=i, sender="claude", kind=k, content=k+"-unique") for i,k in enumerate([phase,other],1)]
    prompt = build_delta_prompt("claude", phase, project, messages, 0)[0]
    assert other+"-unique" in prompt and phase+"-unique" not in prompt


def test_clean_light_speaker(room):
    client, _, adapters, workers, _ = room
    for text in ["first sample", "second sample"]:
        assert client.post("/api/projects/1/chat", json={"target":"all","text":text}).json()["ok"]
    summaries = [w for w in workers if w.agent=="claude" and w.closed]
    assert len(summaries)==2 and all(len(w.prompts)==1 for w in summaries)
    assert "first sample" not in summaries[-1].prompts[0]
    assert not adapters["claude"].calls


@pytest.mark.parametrize("warm_first", [True, False])
def test_warm_and_send_share_start(tmp_path, warm_first):
    entered, release = threading.Event(), threading.Event()
    workers = []
    def factory(a,m,s):
        w = RecordingWorker(a,m, started=entered, release=release)
        workers.append(w)
        if warm_first and len(workers)==1:
            def start():
                entered.set()
                release.wait(3)
            w.start = start
        return w
    pool = sessions.ChatSessionPool(worker_factory=factory, enable_reaper_thread=False)
    def send():
        return pool.send_chat(1,"claude","m",lambda _: "hello",work_dir=str(tmp_path))
    def warm():
        return pool.warm(1,"claude","m" if warm_first else "other")
    with ThreadPoolExecutor(2) as executor:
        a = executor.submit(warm if warm_first else send)
        assert entered.wait(2)
        b = executor.submit(send if warm_first else warm)
        time.sleep(.15)
        release.set()
        a.result()
        b.result()
    pool.close_all()
    assert len(workers)==1 and workers[0].closed and workers[0].prompts==["hello"]


@pytest.mark.parametrize("worker", [sessions.ClaudeChatWorker,sessions.CodexChatWorker,sessions.GeminiChatWorker])
def test_worker_removes_owned_dir(worker, tmp_path):
    instance = worker("test","test")
    folder = Path(instance._ro_dir)
    instance.close()
    exists = folder.exists()
    if exists:
        folder.rmdir()
    assert not exists and tmp_path.exists()


def test_stderr_tail_is_bounded_and_filtered(monkeypatch):
    proc = Mock()
    proc.poll.return_value = None
    proc.stdout = io.StringIO("")
    proc.stderr = io.StringIO("old line\n"*10000 + "api_key=synthetic-value\nlast line\n")
    monkeypatch.setattr(sessions.shutil,"which",lambda _: "dummy")
    monkeypatch.setattr(sessions.subprocess,"Popen",lambda *a,**kw:proc)
    monkeypatch.setattr(sessions,"reap_process_tree",lambda p: None)
    w = sessions.ClaudeChatWorker("test","test")
    try:
        w.start()
        time.sleep(.2)
        assert proc.stderr.tell()==len(proc.stderr.getvalue())
        error = w.send_turn("hi").error
        assert "last line" in error and "synthetic-value" not in error and error.count("old line")<=5
    finally:
        w.close()
        if Path(w._ro_dir).exists():
            Path(w._ro_dir).rmdir()


@pytest.mark.parametrize("action,agent", [("plan","claude"),("approve","gemini"),("fix","gemini")])
def test_stop_work(room, action, agent):
    client, db, adapters, _, _ = room
    base = "/api/projects/1/"
    if action=="approve":
        approval = client.post(base+"plan").json()["state"]["approvals"][0]["id"]
        action += "/"+str(approval)
    entered, release = threading.Event(), threading.Event()
    original = adapters[agent].send
    def delayed(*args,**kwargs):
        entered.set()
        release.wait(3)
        return original(*args,**kwargs)
    adapters[agent].send = delayed
    db.update_project(1,last_gate={"verdict":"old"})
    with ThreadPoolExecutor(1) as executor:
        request = executor.submit(client.post,base+action)
        assert entered.wait(3)
        client.post(base+"stop")
        release.set()
        result = request.result().json()
    assert result.get("stopped") and not result.get("gate")
    state = result["state"]
    assert not state["project"]["last_gate"] and state["active_round"] is None
    assert "may already have changed" in state["messages"][-1]["content"]
    assert not any(c["role"]=="review_build" for a in adapters.values() for c in a.calls)


def test_stop_kills_cli_child_before_late_write(room, tmp_path, monkeypatch):
    import os
    import sys
    from app.adapters import ClaudeAdapter
    if os.name != "nt":
        pytest.skip("Windows wrapper")
    client, _, adapters, _, _ = room
    script = tmp_path / "fake.py"
    script.write_text("""import pathlib, time
root = pathlib.Path(__file__).parent
(root / 'started').touch()
time.sleep(2)
(root / 'late').touch()
""")
    wrapper = tmp_path / "fake.cmd"
    wrapper.write_text(f'@echo off\n"{sys.executable}" "{script}"\n')
    monkeypatch.setattr("app.adapters.shutil.which", lambda name: str(wrapper))
    adapters["claude"].send = ClaudeAdapter().send
    with ThreadPoolExecutor(1) as executor:
        request = executor.submit(client.post, "/api/projects/1/plan")
        for _ in range(100):
            if (tmp_path/"started").exists():
                break
            time.sleep(.03)
        assert (tmp_path/"started").exists()
        client.post("/api/projects/1/stop")
        result = request.result().json()
    time.sleep(2.1)
    assert not (tmp_path/"late").exists()
    assert result["stopped"]
