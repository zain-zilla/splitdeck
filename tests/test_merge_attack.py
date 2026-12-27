"""Nobody but Zilla's press in the OK box may merge, push, undo or build. Plus long steps and Windows habits."""
import os
from pathlib import Path
import threading

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import merge_checks as c, merge_git as g, merge_panel, ok_window
from app.db import Database
from app.main import create_app
from okbox import channel, ok_box
from tests.test_merge_gate import commit, panel, repos  # noqa: F401


@pytest.fixture
def box(tmp_path, monkeypatch):
    """The real box server with nobody in front of it."""
    monkeypatch.setattr(channel, "KEY", tmp_path / "box" / "key")
    monkeypatch.setattr(ok_box, "LOG", tmp_path / "log")
    monkeypatch.setattr(ok_box, "WAIT", .3)
    desk = ok_box.Desk()
    server = ok_box.make_server(desk, 0)
    monkeypatch.setattr(channel.call, "__defaults__", (server.server_address[1], 5))
    monkeypatch.setattr(channel, "PORT", server.server_address[1])
    threading.Thread(target=server.serve_forever, args=(.03,), daemon=True).start()
    yield desk
    server.shutdown()
    server.server_close()


def ready_app(repos, tmp_path):
    p, choice = repos
    db = Database(tmp_path / "app.db")
    db.create_project("Kitchen", p["folder"], [], "x")
    app = create_app(db=db, runner=object(), env_path=tmp_path / "unused", voice_opener=pytest.fail)
    return db, app, choice.model_dump()


def test_every_address_without_a_press(repos, tmp_path, box, monkeypatch):
    p, _ = repos
    root = Path(p["folder"])
    db, app, choice = ready_app(repos, tmp_path)
    # Even with all lamps faked to green, the press is still missing.
    monkeypatch.setattr(c, "run_tests", lambda *a: dict(ok=True))
    monkeypatch.setattr(c, "check", lambda *a: dict(ok=True))
    g.git(root, "remote", "add", "origin", "https://github.com/example/never.git")
    before = g.git(root, "rev-parse", "HEAD")
    with TestClient(app) as web:
        for action in ("preview", "tests", "check"):
            assert web.post(f"/api/projects/1/ready/{action}", json=choice).status_code == 200
        for action in ("merge", "undo", "push", "restart"):
            for body in (choice, {**choice, "answer": "allow"}, {"answer": "allow"}, None):
                r = web.post(f"/api/projects/1/ready/{action}?answer=allow&ok=1", json=body)
                assert r.status_code in (409, 422), (action, body, r.text)
        assert web.post("/api/projects/1/ready/allow", json=choice).status_code == 422
        for path in ("allow", "answer", "decide", "yes"):
            for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
                assert web.request(method, f"/api/ok-box/{path}", json={"answer": "allow"}).status_code in (404, 405)
        assert web.post("/api/ok-box/focus?answer=allow", json={"answer": "allow"}).json()["open"]
    assert g.git(root, "rev-parse", "HEAD") == before and g.clean_main(root)
    assert (root / "file.txt").read_text() == "start"
    assert all(item["answer"] != "allow" for item in ok_box.history())


def test_the_press_merges(repos, tmp_path, box, monkeypatch):
    p, _ = repos
    db, app, choice = ready_app(repos, tmp_path)
    monkeypatch.setattr(ok_box, "WAIT", 5)
    monkeypatch.setattr(c, "run_tests", lambda *a: dict(ok=True))
    monkeypatch.setattr(c, "check", lambda *a: dict(ok=True))
    seen = []

    def zilla():
        card = box.new.get(timeout=8)
        seen.append(card)
        box.decide(card, "allow")
    with TestClient(app) as web:
        for action in ("tests", "check"):
            web.post(f"/api/projects/1/ready/{action}", json=choice)
        threading.Thread(target=zilla, daemon=True).start()
        r = web.post("/api/projects/1/ready/merge", json=choice)
    assert r.status_code == 200 and r.json()["receipt"]["pushed"] is False
    assert seen[0].red and seen[0].sentence == "This puts the new work into your real project."
    assert (Path(p["folder"]) / "file.txt").read_text() == "new"


@pytest.mark.real_question
def test_building_needs_the_box(repos, tmp_path, monkeypatch):
    db, app, _ = ready_app(repos, tmp_path)
    monkeypatch.setattr(ok_window.channel, "call", lambda *a, **k: (_ for _ in ()).throw(OSError()))
    ap = db.create_approval(1, "build", "Build it", "")
    with TestClient(app) as web:
        r = web.post(f"/api/projects/1/approve/{ap['id']}?decision=approved")
        assert r.status_code == 409 and "OK box is closed" in r.json()["detail"]
        assert [a["status"] for a in db.list_approvals(1)] == ["pending"]
        monkeypatch.setattr(ok_window.channel, "call", lambda *a, **k: {"answer": "deny", "reason": "not today"})
        assert web.post(f"/api/projects/1/approve/{ap['id']}?decision=approved").json()["detail"] == "not today"
        # A No in SplitDeck itself never needs the box.
        assert web.post(f"/api/projects/1/approve/{ap['id']}?decision=rejected").status_code == 200


def test_long_step_survives_the_page(repos, tmp_path, monkeypatch):
    p, choice = repos
    gate = threading.Event()
    monkeypatch.setattr(c, "run_tests", lambda *a: gate.wait(10) and dict(ok=True, passed=3))
    app = FastAPI()
    merge_panel.register(app, Database(tmp_path / "x.db"), lambda pid: p, None, patience=.2)
    with TestClient(app) as web:
        base = "/api/projects/1/ready"
        assert web.post(base + "/tests", json=choice.model_dump()).json() == {"running": "tests"}
        assert web.get(base).json()["running"] == "tests"
        assert web.post(base + "/merge", json=choice.model_dump()).status_code == 409
        assert web.get(base + "/result").json() == {"running": "tests"}
        gate.set()
        r = web.get(base + "/result").json()
        while "running" in r:
            r = web.get(base + "/result").json()
        assert r["state"]["tests"]["passed"] == 3
        assert web.get(base + "/result").status_code == 409


def test_undo_can_go_online_after_a_push(repos, panel):  # noqa: F811
    p, choice = repos
    panel.perform(p, "merge", choice)
    data = panel.read(1)
    data["receipt"]["pushed"] = True
    panel.save(1, data)
    receipt = panel.perform(p, "undo")["receipt"]
    assert receipt["undone"] and not receipt["pushed"]
    assert receipt["commit"] == g.git(Path(p["folder"]), "rev-parse", "HEAD")
    with pytest.raises(g.Stop, match="already undone"):
        panel.perform(p, "undo")


def test_power_cut_is_explained(repos, panel):  # noqa: F811
    p, choice = repos
    (Path(p["folder"]) / ".git/MERGE_HEAD").write_text("0" * 40)
    state = panel.perform(p, "preview", choice)["state"]
    assert "Ask Claude" in state["stuck"] and not state["ready"]


def test_windows_line_endings_are_not_a_change(repos, monkeypatch):
    p, _ = repos
    root = Path(p["folder"])
    commit(root, "one\ntwo\n", "lines.txt")
    monkeypatch.setattr(g, "line_endings", lambda exe: "true")
    (root / "lines.txt").unlink()
    g.git(root, "checkout", "--", "lines.txt")
    assert (root / "lines.txt").read_bytes() == b"one\r\ntwo\r\n"
    os.utime(root / "lines.txt", (1, 1))
    assert g.clean_main(root)
    # This is what went wrong before: the same file looked changed.
    monkeypatch.setattr(g, "line_endings", lambda exe: "false")
    assert not g.clean_main(root)


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() != 0, reason="Needs root to change the owner")
def test_work_folder_of_another_user(repos):
    p, choice = repos
    for path in [Path(choice.work), *Path(choice.work).rglob("*")]:
        os.chown(path, 4711, 4711)
    with g.preview(p, choice) as (_, _, state):
        assert state["commits"] == 1


def test_the_checker_gets_everything_in_the_message(repos, panel, monkeypatch):  # noqa: F811
    """Found by Zilla on 27 Dec: the checker saw an empty folder and could never say PASS."""
    from types import SimpleNamespace
    from app.runners import RunResult
    p, choice = repos
    key = "sk_" + "a1b2c3d4" * 5
    commit(Path(choice.work), f"KEY = '{key}'\nprint('hello')\n", "tool.py")
    seen = {}

    def answer(say):
        def run(**kw):
            seen.update(kw)
            return RunResult(True, say(kw["prompt"].split("review the merge of commit ")[1][:40]), "claude-real", complete=True)
        return SimpleNamespace(run=run)
    monkeypatch.undo()
    monkeypatch.setattr(ok_window, "require_click", lambda *args: seen.update(card=args[2]))
    for say, green in ((lambda h: f"All good.\n\n**PASS {h}**\n", True), (lambda h: f"PASS {h}\nBut a bug.\nNO PASS", False), (lambda h: "PASS", False)):
        with g.preview(p, choice) as (_, copy, state):
            g.prepare(copy, state)
            state["tests"] = dict(passed=3, failures=0)
            result = c.check(p, copy, state, choice, answer(say))
        assert result["ok"] is green
    assert "print('hello')" in seen["prompt"] and "3 passed, 0 failed" in seen["prompt"]
    assert key not in seen["prompt"] and result["hidden"] == 2 and "not sent" in seen["card"]
    monkeypatch.setattr(c, "LIMIT", 40)
    with g.preview(p, choice) as (_, copy, state):
        g.prepare(copy, state)
        with pytest.raises(g.Stop, match="too big"):
            c.check(p, copy, state, choice, None)
