"""Second-round merge regressions. All credentials and repositories are disposable."""
import time
from pathlib import Path

import pytest

from app import merge_panel as panel

from app import merge_checks as checks, merge_git as git
from app.python_values import hide_python_values
from okbox import ok_box


@pytest.mark.parametrize("earlier", [
    "## NO PASS", "Verdict: NO PASS", "Result: **NO PASS**", "1. NO PASS",
    "I give NO PASS because of a bug.", "nO **pAsS**", "__NO PASS__", "No\nPass",
])
def test_no_pass_anywhere_wins(earlier):
    assert not checks.clear_verdict(earlier + "\nPASS abc", "abc")


def review_text(tmp_path, monkeypatch, code):
    (tmp_path / "file.py").write_text(code, encoding="utf8")
    diff = "+" + code.replace("\n", "\n+")
    monkeypatch.setattr(checks, "git", lambda _, cmd, *args: diff if cmd == "diff" else "file.py")
    return checks.evidence(tmp_path, dict(base="base", files=["file.py"]))


@pytest.mark.parametrize("line", [
    "if token == expected or debug:", "rows.sort(key=lambda r: r[0])",
    "def f(token: str, key=None):", 'if (e.key === "Enter")', "key=[exec(payload)]",
    "There is a key or password in this text", "if key != other:", "token = expected",
    "key=lookup[index]", "password = input()", "key = a + b", "key = (call())",
])
def test_code_stays_visible(tmp_path, monkeypatch, line):
    body, count = review_text(tmp_path, monkeypatch, line)
    assert body.count(line) == 2 and count == 0


def test_review_hides_literals_only(tmp_path, monkeypatch):
    body, count = review_text(tmp_path, monkeypatch, 'password = "dummy" + compute()\nAPI_KEY=dummy')
    assert count == 4 and "dummy" not in body and body.count("+ compute()") == 2


@pytest.mark.parametrize("line", [
    'password = "dummy', "token = f\"{'dummy'}\"", 'token = f"{{dummy}}"', 'key = """dummy'])
def test_stop_on_ambiguous_literal(tmp_path, monkeypatch, line):
    with pytest.raises(ValueError, match="separate"):
        ok_box.hide_code_values(line)
    try:
        assert "dummy" not in review_text(tmp_path, monkeypatch, line)[0]     # Python itself may still find it
    except git.Stop as exc:
        assert "separate" in str(exc)


@pytest.mark.parametrize("line, value", [
    ("password=ab(cd!99", "ab(cd!99"), ("api_key_id: zzz", "zzz"),
    ("curl -ubob:pw123", "pw123"), ("DB_PASS=simulated-123", "simulated-123"),
    ('passphrase = "dummy phrase"', "dummy phrase"),
    ('password: str = "dummy"', "dummy"), ('password == "dummy"', "dummy"),
    ('os.getenv("PASSWORD", "dummy")', "dummy"),
    ('Authorization: Bearer dummy', "dummy"), ('curl --user bob:dummy', "dummy"),
])
def test_dummy_value_is_private(tmp_path, monkeypatch, line, value):
    assert value not in ok_box.hide_secrets(line)
    try:
        body, hidden = review_text(tmp_path, monkeypatch, line)
    except git.Stop as exc:
        assert "separate" in str(exc) and value not in str(exc)
    else:
        assert value not in body and hidden == 2


def test_f_string_shows_its_code_and_hides_its_words(tmp_path, monkeypatch):
    body, _ = review_text(tmp_path, monkeypatch, 'token = f"dummy{execute()}"\nkey = f"{path.stem}#{slug(name)}"')
    assert "dummy" not in body and body.count('f"[hidden]{execute()}"') == 2
    assert body.count('f"{path.stem}[hidden]{slug(name)}"') == 2


@pytest.mark.parametrize("line", ['if value.startswith("secret:"):', 'assert "SERVICE_API_KEY=" in example'])
def test_a_closing_quote_is_not_a_secret(tmp_path, monkeypatch, line):
    body, hidden = review_text(tmp_path, monkeypatch, line)
    assert body.count(line) == 2 and hidden == 0


@pytest.mark.parametrize("line, shown", [
    # The five cases from the review of 28 December.
    ('if value.startswith("secret:") or token == "DUMMY-42!": run()', 'if value.startswith("secret:") or token == [hidden]: run()'),
    ('if value.startswith("secret:") and allowed("admin"): run()', 'if value.startswith("secret:") and allowed("admin"): run()'),
    ('password = f"{date.today():DUMMY-42!}"', 'password = f"{date.today():[hidden]}"'),
    ('password = ("DUMMY-42!")', "password = ([hidden])"),
    ('api_key = f"{prefix}" "DUMMY-42!"', 'api_key = f"{prefix}" [hidden]'),
    # The same mistakes in other shapes.
    ('password = os.environ.get("PASSWORD", "DUMMY") or "DUMMY"', 'password = os.environ.get("PASSWORD", [hidden]) or [hidden]'),
    ('config["password"] = "DUMMY"', 'config["password"] = [hidden]'),
    ('password: str | None = "DUMMY"', "password: str | None = [hidden]"),
    ('if (password := "DUMMY"): run("now")', 'if (password := [hidden]): run("now")'),
    ('user, password = "bob", "DUMMY"', "user, password = [hidden], [hidden]"),
    ('password = str("DUMMY") + load("name")', 'password = str([hidden]) + load("name")'),
    ('key = f"{n:04d}{x!r:>10}"', 'key = f"{n:04d}{x!r:>10}"'),
    ('key = data["a"] if mode == "b" else "DUMMY"', 'key = data["a"] if mode == "b" else [hidden]'),
    ("x = \"it's password='DUMMY'\"", "x = \"it's password=[hidden]\""),
    ('x = "{\\"password\\": \\"DUMMY\\"}"', 'x = "{\\"password\\": [hidden]}"'),
    ("don't use password='DUMMY' because it isn't safe", "don't use password=[hidden] because it isn't safe"),
    ('write("API_KEY=" + "DUMMY", "name")', 'write("API_KEY=" + [hidden], "name")'),
    ("token = `${id}-DUMMY`", "token = `${id}[hidden]`"),
])
def test_only_the_value_is_hidden(tmp_path, monkeypatch, line, shown):
    body, _ = review_text(tmp_path, monkeypatch, line)
    assert "DUMMY" not in body and body.count(shown) == 2


def test_a_value_on_the_next_lines_is_hidden(tmp_path, monkeypatch):
    code = 'password = (\n    "DUMMY"\n    "DUMMY"\n)\nname = "bob"\nlogin(api_key="DUMMY"\n      "DUMMY", name="eve")\nrun("now")'
    body, _ = review_text(tmp_path, monkeypatch, code)
    assert "DUMMY" not in body
    assert all(body.count(text) == 2 for text in ('name = "bob"', 'name="eve")', 'run("now")'))


# The second check of 28 December, and more layouts. The first word is the language: the line reader also has to work alone.
LAYOUTS = [
    ("any", 'api_key = (  # local fallback\n    "DUMMY"\n)'),
    ("any", 'user, password="bob", "DUMMY"'),
    ("any", 'settings[ "api_key" ] = "DUMMY"'),
    ("any", 'const token = (  // local\n    "DUMMY"\n)'),
    ("py", 'auth = os.getenv(\n    "PASSWORD",\n    "DUMMY"\n)'),
    ("py", 'config = {\n    "password"\n    :\n    "DUMMY",\n}'),
    ("py", 'config.setdefault(\n    "secret",  # comment\n    "DUMMY")'),
    ("py", 'def login(name, *, token: str\n          = "DUMMY"): pass'),
    ("py", '(user,\n password) = ("bob",\n             "DUMMY")'),
    ("py", 'self . password \\\n = "DUMMY"'),
    ("py", 'key = """\nDUMMY\nDUMMY\n"""'),
    ("py", 'if load("DUMMY PLACE") == 1 or "DUMMY" == self.password: pass'),
    ("py", 'password = [\n  "DUMMY"\n  # and\n  "DUMMY",\n][0]'),
]


@pytest.mark.parametrize("language, code", LAYOUTS)
def test_the_layout_does_not_matter(tmp_path, monkeypatch, language, code):
    try:
        body, _ = review_text(tmp_path, monkeypatch, code + '\nrun("now")')
    except git.Stop:
        return
    assert "DUMMY" not in body.replace("DUMMY PLACE", "") and body.count('run("now")') == 2
    if language == "any":
        assert "DUMMY" not in ok_box.hide_code_values(code)


def test_python_finds_the_values_and_keeps_every_line():
    root = Path(__file__).resolve().parents[1]
    for file in [*(root / "app").glob("*.py"), *(root / "tests").glob("*.py"), *(root / "okbox").glob("*.py")]:
        source = file.read_text(encoding="utf8")
        assert len(hide_python_values(source)) == source.count("\n") + 1
    assert hide_python_values('caf\u00e9 = "\u00e9"; password = "DUMMY"; run("now")') == ['caf\u00e9 = "\u00e9"; password = [hidden]; run("now")']
    assert hide_python_values("password = (") == ["password = ("]


def test_the_old_version_is_hidden_too(tmp_path):
    repo = tmp_path / "review"
    repo.mkdir()
    run = lambda *args: git.git(repo, *args)
    run("init", "-q", "-b", "main", "--template=")
    old = 'auth = os.getenv(\n    "PASSWORD",\n    "DUMMY-OLD"\n)\nrun("now")\n'
    for text in (old, old.replace("DUMMY-OLD", "DUMMY-NEW")):
        (repo / "a.py").write_bytes(text.replace("\n", "\r\n").encode())
        run("add", ".")
        run("commit", "-m", "x")
    body, _ = checks.evidence(repo, dict(base=run("rev-parse", "HEAD~1").strip(), files=["a.py"]))
    assert "DUMMY" not in body and body.count("[hidden]") == 3 and 'run("now")' in body


def test_long_lines_do_not_hang_the_review():
    start = time.monotonic()
    for piece in ('password = "a" + ', "token: a.b|", "x" * 20, "key, ", "\"'"):
        try:
            ok_box.hide_code_values(piece * (60_000 // len(piece)))
        except ValueError:
            pass
    assert time.monotonic() - start < 10


def test_real_splitdeck_code_can_be_reviewed():
    """The rule must not stop ordinary work. These files tripped it before."""
    root = Path(__file__).resolve().parents[1]
    for name in ("app/runners.py", "app/main.py", "app/db.py", "static/app.js", "tests/test_part_d_voice.py"):
        for line in (root / name).read_text(encoding="utf8").splitlines():
            ok_box.hide_code_values(line)


def test_sensitive_operators_stay_visible(tmp_path, monkeypatch):
    code = 'if password == "dummy": run()\npassword: str = "dummy"\nos.getenv("PASSWORD", "dummy")'
    body, _ = review_text(tmp_path, monkeypatch, code)
    assert "dummy" not in body
    for text in ("if password == [hidden]: run()", "password: str = [hidden]", 'os.getenv("PASSWORD", [hidden])'):
        assert body.count(text) == 2


def test_assets_named_in_review_and_merge_card(tmp_path, monkeypatch):
    root = Path(__file__).resolve().parents[1] / "static"
    files = {"logo.PNG": root / "favicon-16.png", "design logo.webp": root / "look/logo_top.webp",
             "body.woff2": root / "look/lexend.woff2"}
    repo = tmp_path / "review"
    repo.mkdir()
    run = lambda *args: git.git(repo, *args)
    run("init", "-q", "-b", "main", "--template=")
    run("commit", "--allow-empty", "-m", "base")
    base = run("rev-parse", "HEAD")
    for name, source in files.items():
        (repo / name).write_bytes(source.read_bytes())
    (repo / "button.py").write_text("render_button()")
    run("add", ".")
    run("commit", "-m", "add logo and button")
    state = dict(base=base, head=run("rev-parse", "HEAD"), files=[*files, "button.py"])
    body, _ = checks.evidence(repo, state)
    assert "not shown" in body.lower() and "+render_button()" in body
    assert "Binary files" not in body
    assert all(name in body.split("not shown")[-1] for name in files)
    cards = []
    monkeypatch.setattr(panel, "prepare", lambda *a: None)

    def cancel(project, tool, message):
        cards.append(message)
        raise git.Stop("declined")

    monkeypatch.setattr(panel.ok_window, "require_click", cancel)
    choice = checks.Choice(work="trial", branch="topic", builder="gpt", reviewer="claude")
    with pytest.raises(git.Stop, match="declined"):
        panel.Panel(None, None).merge({}, choice, repo, repo, state, {})
    assert "not shown" in cards[0].lower() and all(name in cards[0] for name in files)
    (repo / "logo.PNG").unlink()
    run("commit", "-am", "remove logo")
    state.update(base=state["head"], files=["logo.PNG"])
    assert "logo.PNG" in checks.evidence(repo, state)[0].split("not shown")[-1]


@pytest.mark.parametrize("name", ["fake.png", "fake.jpg", "fake.jpeg", "fake.webp", "fake.gif",
                                  "fake.woff2", "fake.ico", "unsafe.exe"])
def test_disguised_binary_or_code_cannot_pass(tmp_path, monkeypatch, name):
    data = b"print('not an image')" if name == "fake.png" else b"MZ\0dummy"
    (tmp_path / name).write_bytes(data)
    monkeypatch.setattr(checks, "git", lambda _, cmd, *a: "" if cmd == "diff" else name)
    with pytest.raises(git.Stop, match=name):
        checks.evidence(tmp_path, dict(base="base", files=[name]))


@pytest.mark.parametrize("marker", ["MERGE_HEAD", "REVERT_HEAD"])
def test_interrupted_operation_has_plain_help(tmp_path, marker):
    (tmp_path / ".git").mkdir()
    (tmp_path / ".git" / marker).touch()
    message = git.cut_off(tmp_path)
    assert "Claude" in message and "folder" in message and "Close" in message
    assert "your files" in message.lower() and "--abort" not in message and "git status" not in message


@pytest.mark.parametrize("operation", ["merge", "undo"])
def test_stopped_operation_has_plain_help(tmp_path, monkeypatch, operation):
    def fake_git(root, cmd, *args):
        if cmd == operation or cmd == "revert":
            if root == tmp_path:
                raise git.Stop("Rejected")
        return "base"

    monkeypatch.setattr(panel, "git", fake_git)
    for name in ("prepare", "unchanged", "protect_local_files", "require_main"):
        monkeypatch.setattr(panel, name, lambda *args: None)
    monkeypatch.setattr(panel, "fetch", lambda *args: "base")
    monkeypatch.setattr(panel, "undo_paths", lambda *args: [])
    monkeypatch.setattr(panel.ok_window, "require_click", lambda *a: None)
    with pytest.raises(git.Stop) as error:
        if operation == "undo":
            panel.undo({}, tmp_path, dict(commit="base", branch="topic"))
        else:
            choice = checks.Choice(work="trial", branch="topic", builder="gpt", reviewer="claude")
            state = dict(base="base", head="head", files=[])
            panel.Panel(None, None).merge({}, choice, tmp_path, tmp_path / "trial", state, {})
    message = str(error.value)
    assert ("Nothing was merged" if operation == "merge" else "Nothing was undone") in message
    assert "your files" in message.lower() and "Close" in message and "Claude" in message
    assert "git status" not in message and "--abort" not in message
