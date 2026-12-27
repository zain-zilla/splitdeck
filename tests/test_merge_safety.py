"""Regression cases for the native merge gate. Only disposable repositories and dummy data."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app import adapters, merge_checks as c
from app.runners import RunResult
from okbox import ok_box as box
from app import merge_git as g, merge_panel as m
from tests.test_merge_gate import commit, panel, repos  # noqa: F401


@pytest.fixture
def removed(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    git = lambda *args: g.git(root, *args)
    git("init", "-q", "-b", "main", "--template=")
    (root / "docs").mkdir()
    commit(root, "original", "docs/note.txt")
    base = git("rev-parse", "HEAD")
    git("rm", "docs/note.txt")
    (root / ".gitignore").write_text("docs\n")
    git("add", ".gitignore")
    commit(root, "introduced", "new.txt")
    head = git("rev-parse", "HEAD")
    merged = git("commit-tree", git("write-tree"), "-p", base, "-p", head, "-m", "fixture")
    git("update-ref", "refs/heads/main", merged, head)
    return root, dict(commit=merged, branch="topic")


@pytest.mark.parametrize("parent,late", [(False, False), (True, False), (False, True)])
def test_undo_preserves_ignored_work(removed, monkeypatch, parent, late):
    root, receipt = removed
    path = root / "docs"
    if not parent:
        path /= "note.txt"
    if m.os.name == "nt":
        path = path.with_name(path.name.upper())
    calls = []

    def write_local():
        path.parent.mkdir(exist_ok=True)
        path.write_text("local only")

    def click(project, tool, message):
        calls.append(message)
        if late:
            write_local()

    monkeypatch.setattr(m.ok_window, "require_click", click)
    if not late:
        write_local()
    with pytest.raises(g.Stop, match="(?i)docs"):
        m.undo({}, root, receipt)
    assert len(calls) == int(late)
    assert path.read_text() == "local only"
    assert g.git(root, "rev-parse", "HEAD") == receipt["commit"]


def test_undo_lists_removals(removed, monkeypatch):
    root, receipt = removed
    calls = []
    monkeypatch.setattr(m.ok_window, "require_click", lambda p, t, message: calls.append(message))
    m.undo({}, root, receipt)
    assert "new.txt" in calls[0] and ".gitignore" in calls[0]
    assert (root / "docs/note.txt").read_text() == "original"


def intercept_git(monkeypatch, root, commands, action):
    original = m.git
    fired = []

    def intercept(path, *args, **kwargs):
        if path == root and args[0] in commands and not fired:
            fired.append(args[0])
            action()
        return original(path, *args, **kwargs)

    monkeypatch.setattr(m, "git", intercept)
    return fired


def stage_later(root):
    (root / "later.txt").write_text("keep")
    g.git(root, "add", "later.txt")


@pytest.mark.parametrize("operation", ["merge", "undo"])
def test_last_second_stage_stays_separate(repos, panel, monkeypatch, operation):
    project, choice = repos
    root = Path(project["folder"])
    if operation == "undo":
        panel.perform(project, "merge", choice)
    fired = intercept_git(monkeypatch, root, {"commit", "update-ref"}, lambda: stage_later(root))
    panel.perform(project, operation, choice)
    assert fired == ["update-ref"]
    assert g.git(root, "diff", "--cached", "--name-only") == "later.txt"
    assert "later.txt" not in g.git(root, "ls-tree", "--name-only", "HEAD")
    assert not g.cut_off(root)


def test_source_moves_at_publication(repos, panel, monkeypatch):
    project, choice = repos
    root = Path(project["folder"])
    before = g.git(root, "rev-parse", "HEAD")
    intercept_git(monkeypatch, root, {"commit", "commit-tree"}, lambda: commit(Path(choice.work), "later"))
    with pytest.raises(g.Stop, match="moved"):
        panel.perform(project, "merge", choice)
    assert g.git(root, "rev-parse", "HEAD") == before


@pytest.mark.parametrize("operation", ["merge", "undo"])
def test_stop_never_discards_concurrent_work(repos, panel, monkeypatch, operation):
    project, choice = repos
    root = Path(project["folder"])
    if operation == "undo":
        panel.perform(project, "merge", choice)
    before = g.git(root, "rev-parse", "HEAD")
    intercept_git(monkeypatch, root, {"write-tree"}, lambda: stage_later(root))
    with pytest.raises(g.Stop, match="Ask Claude"):
        panel.perform(project, operation, choice)
    assert (root / "later.txt").read_text() == "keep"
    assert "later.txt" in g.git(root, "diff", "--cached", "--name-only")
    assert g.git(root, "rev-parse", "HEAD") == before


@pytest.fixture
def verdict(monkeypatch, tmp_path):
    monkeypatch.setattr(c.ok_window, "require_click", lambda *a: None)
    monkeypatch.setattr(c, "git", lambda *a: "")
    project = {"roles": {"builder": "gemini"}}
    state = dict(base="b"*40, head="a"*40, files=[])

    def evaluate(result, reviewer="claude"):
        choice = c.Choice(work=str(tmp_path), branch="topic", builder="gemini", reviewer=reviewer)
        return c.check(project, tmp_path, state, choice, SimpleNamespace(run=lambda **kw: result))["ok"]
    return evaluate


PASS = "PASS " + "a"*40


def test_unconfirmed_or_fake_cannot_pass(verdict):
    assert not verdict(RunResult(True, PASS, "stub"))
    assert not verdict(RunResult(True, PASS, "stub", is_fake=True, complete=True))


def test_claude_needs_final_text(verdict):
    partial = json.dumps(dict(type="assistant", message=dict(content=[dict(type="text", text=PASS)])))

    def parse(*events):
        raw = "\n".join(['{"type":"system"}', partial, *(json.dumps(e) for e in events)])
        return RunResult.from_adapter_result(adapters.ClaudeAdapter._parse_claude_output(
            raw, model="stub", session_id="", duration_ms=1))

    assert parse().text == PASS
    assert not verdict(parse())
    assert not verdict(parse(dict(type="result", result="")))
    assert not verdict(parse(dict(result=PASS)))
    assert not verdict(parse(dict(type="result", result=PASS, is_error=True)))
    assert not verdict(parse(dict(type="result", result="NO PASS")))
    assert verdict(parse(dict(type="result", result=PASS)))


def test_gpt_needs_completed_turn(verdict, monkeypatch):
    monkeypatch.setattr(adapters.shutil, "which", lambda name: name)
    message = dict(type="item.completed", item=dict(type="agent_message", text=PASS))
    done = dict(type="turn.completed")

    def evaluate(*events):
        output = "\n".join(map(json.dumps, events))
        monkeypatch.setattr(adapters, "_run_cli", lambda *a, **k: SimpleNamespace(
            returncode=0, stdout=output, stderr=""))
        result = adapters.CodexAdapter().send("review", "chat", "read-only")
        assert result.text == PASS
        return verdict(RunResult.from_adapter_result(result), "gpt")

    assert not evaluate(message)
    assert not evaluate(done, message)
    assert not evaluate(message, dict(type="turn.failed"))
    assert evaluate(message, done)


def test_gemini_requires_success_and_verdict(verdict, monkeypatch):
    monkeypatch.setattr(adapters.shutil, "which", lambda name: name)
    for code, text, expected in [(0, PASS, True), (0, "still thinking", False), (1, PASS, False)]:
        monkeypatch.setattr(adapters, "_run_cli", lambda *a, **k: SimpleNamespace(
            returncode=code, stdout=text, stderr=""))
        result = adapters.GeminiAdapter().send("review", "chat", "read-only")
        assert result.complete == (code == 0)
        project = {"roles": {"builder": "gpt"}}
        choice = c.Choice(work="example", branch="topic", builder="gpt", reviewer="gemini")
        runner = SimpleNamespace(run=lambda **kw: RunResult.from_adapter_result(result))
        assert c.check(project, Path.cwd(), dict(head="a"*40, base="b"*40, files=[]), choice, runner)["ok"] == expected


@pytest.mark.parametrize("text", ["> "+PASS, "NO PASS\n"+PASS, "PASS old\n"+PASS,
                                  "**NO PASS**\n"+PASS, "> NO PASS\n"+PASS, PASS+"\n"+PASS,
                                  "*"+PASS, "_"+PASS+"_extra", PASS+"\nmore"])
def test_ambiguous_verdict_fails(verdict, text):
    assert not verdict(SimpleNamespace(ok=True, complete=True, text=text, is_fake=False, error=""))


@pytest.mark.parametrize("mark", ["", "**", "`"])
def test_clear_verdict_passes(verdict, mark):
    assert verdict(SimpleNamespace(ok=True, complete=True, text="Reviewed.\n"+mark+PASS+mark,
                                   is_fake=False, error=""))


def test_mask_all_card_fields_and_history(tmp_path, monkeypatch):
    monkeypatch.setattr(box, "LOG", tmp_path / "history.json")
    raw = 'password = "dummy value"'
    card = box.Card("deck", raw, raw, "curl -u demo:dummy1 --user demo:dummy2")
    desk = box.Desk()
    desk.decide(card, "deny", raw)
    box.log(card)
    for text in (card.folder, card.tool, card.command, card.reason, str(box.history())):
        assert "dummy" not in text and "[hidden]" in text
    assert "demo:" in card.command
    code = "password = input()\ntoken = get_token()"
    assert box.hide_secrets(code) == code


def test_mask_only_values_in_review(tmp_path, monkeypatch):
    code = 'password = "dummy value"\ntoken = get_token()\nmarker = 42 # sk_' + 'a'*32
    (tmp_path / "file.py").write_text(code)
    monkeypatch.setattr(c, "git", lambda _, cmd, *args: "+"+code.replace("\n", "\n+") if cmd == "diff" else "file.py")
    body, count = c.evidence(tmp_path, dict(base="base", files=["file.py"]))
    assert count == 4
    assert "dummy" not in body and "a"*32 not in body
    assert body.count("marker = 42") == body.count("token = get_token()") == 2


def test_cannot_approve_hidden_change(tmp_path, monkeypatch):
    (tmp_path / "opaque").write_bytes(b"\0data")
    monkeypatch.setattr(c, "git", lambda _, cmd, *args: "Binary files differ" if cmd == "diff" else "opaque")
    with pytest.raises(g.Stop, match="opaque"):
        c.evidence(tmp_path, dict(base="base", files=["opaque"]))
