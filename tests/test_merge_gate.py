from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

from app import merge_git as g, merge_checks as c
from app.runners import RunResult


@pytest.fixture
def repos(tmp_path, monkeypatch):
    original_run = g.run
    def diagnostic(path, args, *rest, **more):
        code, out = original_run(path, args, *rest, **more)
        if code:
            print("Exit", code, out[-500:])
        return code,out
    monkeypatch.setattr(g,"run",diagnostic)
    project = tmp_path / "Küche"
    work = tmp_path / "Büro"
    project.mkdir()
    work.mkdir()
    g.git(project, "init", "-q", "-b", "main")
    commit(project, "start")
    g.git(work, "init", "-q", "-b", "main")
    base = g.fetch(work, project, "refs/heads/main")
    g.git(work, "checkout", "-q", "-b", "feat/ö", base)
    commit(work, "new")
    return (dict(id=1, folder=str(project), roles={"builder":"gpt"}),
            c.Choice(work=str(work), branch="feat/ö", builder="gpt", reviewer="claude"))


def commit(repo, text, name="file.txt"):
    (repo / name).write_text(text, encoding="utf8")
    g.git(repo, "add", "--", name)
    g.git(repo, "commit", "--quiet", "-m", "test")


def test_clean_unicode_and_moving_source(repos):
    p, choice = repos
    with g.preview(p, choice) as (root, copy, s):
        assert s["commits"] == 1 and s["clean"] and not s["conflict"]
        assert s["files"] == ["file.txt"]
        g.prepare(copy, s)
        assert (copy/"file.txt").read_text() == "new"
        assert (root/"file.txt").read_text() == "start"
        commit(Path(choice.work), "later")
        with pytest.raises(g.Stop, match="moved"):
            g.unchanged(root, copy, choice, s)
    assert not copy.exists()


def test_conflict_dirty_wrong_branch_and_deleted(repos):
    p, choice = repos
    root = Path(p["folder"])
    commit(root, "different")
    (root/"untracked").touch()
    with g.preview(p, choice) as (_, copy, s):
        assert s["conflict"] and not s["clean"]
        with pytest.raises(g.Stop):
            g.prepare(copy,s)
    (root/"untracked").unlink()
    g.git(root, "checkout", "-q", "-b", "other")
    assert not g.clean_main(root)
    choice.work += "gone"
    with pytest.raises(g.Stop):
        with g.preview(p,choice):
            pytest.fail()


@pytest.mark.parametrize("bad",["-f", "a..b", "a;exit", "../main", "x.lock", "a b", "test:main"])
def test_branch(bad):
    with pytest.raises(g.Stop):
        g.branch_ref(bad)


def test_secret_names(repos):
    p, choice = repos
    for name in (".env", ".env.local", "key.pem", "login.key", "id_rsa", "data.sqlite3", "save.db"):
        assert g.restricted(name)
    commit(Path(choice.work), "dummy", "private.key")
    with g.preview(p, choice) as (_, copy, s):
        assert "private.key" in s["blocked"]
        with pytest.raises(g.Stop):
            g.prepare(copy, s)


def test_timeout(tmp_path):
    with pytest.raises(g.Stop, match="Time ran out"):
        g.run(tmp_path,[sys.executable,"-c","import time; time.sleep(25)"],.2)


def test_numbers_and_reasons():
    failed = "FAILED test_demo.py::test_x - bad\n1 failed, 2 passed in 0.2s"
    assert not c.numbers("pytest",1,failed,{})["ok"]
    assert c.numbers("pytest",1,failed,{"test_demo.py::test_x":"known"})["ok"]
    assert not c.numbers("pytest",2,failed,{"test_demo.py::test_x":"known"})["ok"]
    assert not c.numbers("pytest",1,"interrupted",{})["ok"]
    with pytest.raises(ValueError):
        c.Choice(work="x",branch="a",builder="gpt",reviewer="claude",known={"a":" "})


def test_tests_and_independent_check(repos, monkeypatch):
    p, choice = repos
    monkeypatch.setattr(c.ok_window,"require_click",lambda *args: None)
    commit(Path(choice.work),"def test_example(): assert 2+2 == 4\n","test_example.py")
    with g.preview(p,choice) as (_, copy, s):
        g.prepare(copy,s)
        assert c.run_tests(p,copy,s,choice,20)["passed"] == 1
        def answer(**kwargs):
            assert kwargs["allow_edits"] is False and s["head"] in kwargs["prompt"]
            assert "def test_example()" in kwargs["prompt"].split("FILE AFTER THE MERGE: test_example.py")[1]
            return RunResult(True,"PASS "+s["head"],"stub",complete=True)
        assert c.check(p,copy,s,choice,SimpleNamespace(run=answer))["ok"]
        assert not c.check(p,copy,s,choice,SimpleNamespace(run=lambda **kw: RunResult(True,"PASS old","stub",complete=True)))["ok"]
        choice.reviewer = choice.builder
        with pytest.raises(g.Stop,match="checker"):
            c.check(p,copy,s,choice,None)



@pytest.fixture
def panel(repos, tmp_path, monkeypatch):
    from app.merge_panel import Panel
    from app.db import Database
    p, choice = repos
    gate = Panel(Database(tmp_path/"gate.db"), None)
    monkeypatch.setattr(c.ok_window, "require_click", lambda *args: None)
    monkeypatch.setattr(c,"run_tests",lambda *args:dict(ok=True))
    monkeypatch.setattr(c,"check",lambda *args:dict(ok=True))
    gate.perform(p,"tests",choice)
    assert gate.perform(p,"check",choice)["state"]["ready"]
    return gate


@pytest.mark.parametrize("later",["none","compatible","conflict"])
def test_merge_and_undo(repos,panel,later):
    p, choice = repos
    root = Path(p["folder"])
    panel.perform(p,"merge",choice)
    assert len(g.git(root,"rev-list","-1","--parents","HEAD").split()) == 3
    assert (root/"file.txt").read_text()=="new"
    assert not panel.status(p)["receipt"]["pushed"]
    if later == "compatible":
        commit(root,"keep","later")
    if later == "conflict":
        commit(root,"dependent")
        with pytest.raises(g.Stop,match="conflicts"):
            panel.perform(p,"undo")
        assert (root/"file.txt").read_text()=="dependent" and g.clean_main(root)
        return
    before = g.git(root,"rev-parse","HEAD")
    type(panel)(panel.store,None).perform(p,"undo")
    assert g.git(root,"rev-parse","HEAD^")==before
    assert (root/"file.txt").read_text()=="start" and g.clean_main(root)
    if later == "compatible":
        assert (root/"later").read_text()=="keep"


def test_stale_restart_and_busy(repos,panel,monkeypatch):
    p, choice = repos
    restart = type(panel)(panel.store,None)
    assert restart.status(p)["choice"]["branch"] == choice.branch
    with pytest.raises(g.Stop,match="three checks"):
        restart.perform(p,"merge",choice)
    def competing(*args):
        with pytest.raises(g.Stop,match="Another Git"):
            panel.perform(p,"merge",choice)
        commit(Path(p["folder"]),"else","newfile")
    monkeypatch.setattr(c.ok_window,"require_click",competing)
    with pytest.raises(g.Stop,match="moved"):
        panel.perform(p,"merge",choice)
    assert (Path(p["folder"])/"file.txt").read_text()=="start"


def test_change_during_run(repos,panel,monkeypatch):
    p, choice = repos
    def moving(*args):
        commit(Path(choice.work),"next")
        return dict(ok=True)
    monkeypatch.setattr(c,"run_tests",moving)
    with pytest.raises(g.Stop,match="moved"):
        panel.perform(p,"tests",choice)
    state = panel.perform(p,"preview",choice)["state"]
    assert not state["ready"] and "tests" not in state and "check" not in state


def test_push_separate_and_denied(repos,panel,monkeypatch):
    p, choice = repos
    root=Path(p["folder"])
    panel.perform(p,"merge",choice)
    g.git(root,"remote","add","origin","https://github.com/example/never.git")
    def deny(project,tool,command):
        assert "git push" in command and "github.com/example/never" in command
        raise g.Stop("declined")
    monkeypatch.setattr(c.ok_window,"require_click",deny)
    original=g.git
    def no_network(path,*args,**kwargs):
        assert args[0] != "push"
        return original(path,*args,**kwargs)
    monkeypatch.setattr("app.merge_panel.git",no_network)
    with pytest.raises(g.Stop,match="declined"):
        panel.perform(p,"push")
