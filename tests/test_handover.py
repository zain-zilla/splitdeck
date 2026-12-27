import time
from threading import Event
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient

from app.db import Database
from app.handover import offer
from app.main import create_app
from app.runners import RunResult

BASE = "/api/projects/1"


def windows(short, week, reset=None):
    return {"windows": [{"label": label, "percent_left": left, "status": "ok", "reset_epoch": reset}
                        for label, left in (("5-hour", short), ("weekly", week))]}


def test_two_balances():
    assert not offer({}, "gpt", 0)
    providers = dict(gpt=windows(12, 80), gemini=windows(91, 18), claude=windows(60, 55))
    assert offer(providers, "gpt", 0)["to"] == "claude"
    providers["claude"] = windows(100, None)
    assert offer(providers, "gpt", 0)["to"] == "gemini"
    providers["gemini"] = windows(90, 9)
    assert not offer(providers, "gpt", 0)
    providers["gpt"] = windows(10, 70, 650)
    assert offer(providers, "gpt", 50) == {"left": 10, "reset": 650}
    assert not offer(providers, "gpt", 700)
    providers["gpt"] = windows(15, 80)
    assert not offer(providers, "gpt", 0)


class Quota:
    low = "gpt"

    def get_gpt_limits(self):
        return windows(12 if self.low == "gpt" else 80, 70)

    def get_gemini_limits(self):
        return windows(65, 11 if self.low == "gemini" else 80)


class Runner:
    def __init__(self):
        self.calls = []
        self.started, self.release = Event(), Event()

    def run(self, agent, prompt, **kw):
        self.calls.append(agent)
        if "busy now" in prompt:
            self.started.set()
            self.release.wait(7)
        return RunResult(True, "3 tests passed\nNext: menu\n" + "x"*2000, "stub")


def test_handover_limits_and_stop(tmp_path):
    db = Database(tmp_path / "app.db")
    db.create_project("Demo", str(tmp_path), [], "brief")
    runner, quota = Runner(), Quota()
    with TestClient(create_app(db=db, runner=runner, usage_provider=quota)) as c:
        c.get("/api/usage")
        c.post(BASE + "/chat", json=dict(target="gpt", text="Review the page"))
        msg = db.get_messages(1)[-1]
        db.add_missing_card(1, "gpt", "Which menu?")
        with db.connect() as conn:
            conn.execute("INSERT INTO side_changes(project,name) VALUES(1,'menu.html')")
        for hop, agent in enumerate(("gpt", "gemini"), 1):
            quota.low = agent
            c.get("/api/usage")
            hint = c.get(BASE + "/handover").json()[agent]
            route = BASE + "/handover/" + str(hint["message"])
            cid, = c.post(route).json()
            assert c.post(route).status_code == 409
            card = c.get(BASE).json()["job_cards"][-1]
            assert len(runner.calls) == hop
            assert card["hops"] == hop
            if hop == 1:
                text = card["text"]
                assert all(phrase in text for phrase in ["Review the page", "menu.html", "3 tests passed", "Which menu?"])
                assert msg["content"][:1500] in text and msg["content"][:1501] not in text
            assert c.post(f"{BASE}/cards/{cid}/start").is_success
            for _ in range(80):
                if c.get(BASE).json()["job_cards"][-1]["status"] == "done":
                    break
                time.sleep(.05)
            else:
                raise AssertionError("Job did not finish")
        quota.low = "gpt"
        c.get("/api/usage")
        assert not c.get(BASE + "/handover").json()
        assert runner.calls == ["gpt", "gemini", "gpt"]


def test_source_must_exit_before_relay(tmp_path):
    db = Database(tmp_path / "app.db")
    db.create_project("Demo", str(tmp_path), [], "brief")
    runner = Runner()
    with TestClient(create_app(db=db, runner=runner, usage_provider=Quota())) as c, ThreadPoolExecutor(1) as pool:
        c.get("/api/usage")
        c.post(BASE + "/chat", json=dict(target="gpt", text="Plan"))
        mid = db.get_messages(1)[-1]["id"]
        cid, = c.post(f"{BASE}/handover/{mid}").json()
        task = pool.submit(c.post, BASE + "/chat", json=dict(target="gpt", text="busy now"))
        try:
            assert runner.started.wait(4)
            assert c.post(f"{BASE}/cards/{cid}/start").is_success
            time.sleep(.4)
            assert c.get(BASE).json()["job_cards"][0]["status"] == "waiting"
            assert runner.calls == ["gpt", "gpt"]
        finally:
            runner.release.set()
        task.result(10)
        for _ in range(60):
            if c.get(BASE).json()["job_cards"][0]["status"] == "done":
                break
            time.sleep(.05)
        assert runner.calls == ["gpt", "gpt", "gemini"]
