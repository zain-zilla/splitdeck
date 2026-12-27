import pytest
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app


@pytest.fixture()
def client(tmp_path):
    db = Database(tmp_path / "test.db")
    db.create_project("Side", str(tmp_path), [], "Demo")
    with TestClient(create_app(db=db, runner=object()), base_url="http://127.0.0.1:8766") as c:
        yield c


@pytest.mark.parametrize("action", ["plan", "fix", "stop", "approve/1"])
def test_origin_guard(client, action):
    path = "/api/projects/1/" + action
    for origin in ("null", "https://example.org", "http://localhost:8766",
                   "https://127.0.0.1:8766", "http://127.0.0.1:8765", "http://127.0.0.1:8766/"):
        assert client.post(path, headers={"Origin": origin}).status_code == 403
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        assert client.request(method, path, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_local_requests(client):
    path = "/api/projects/1/stop"
    for headers in ({}, {"Origin": "http://127.0.0.1:8766"},
                    {"Host": "localhost:8766", "Origin": "http://localhost:8766"}):
        assert client.post(path, headers=headers).status_code == 200
    assert client.post(path, headers=[("Origin", "http://127.0.0.1:8766"), ("Origin", "null")]).status_code == 403
    for host in ("other", "localhost:", "localhost:70000", "localhost@other"):
        assert client.get("/", headers={"Host": host}).status_code == 403


def get(client, name):
    return client.get("/api/projects/1/side/file", params={"name": name})


def test_file_boundaries(client, tmp_path):
    for name in ("../x.txt", str(tmp_path / "x.txt"), r"C:\x.txt", ".env", ".git/config.txt",
                 "keys.json", "token.txt", "demo.db", "notes.sqlite.txt", "x.txt:stream.txt"):
        assert get(client, name).status_code == 404
    for name, content in (("wrong.png", b"<html>"), ("fake.txt", b"abc\x00"), ("bad.md", b"sk-" + b"x"*24),
                          (".hidden.txt", b"hidden"), ("wrong.gif", b"GIF8-no")):
        (tmp_path / name).write_bytes(content)
        assert get(client, name).status_code == 404
    path = tmp_path / "demo.txt"
    path.touch()
    assert get(client, path.name).text == ""
    path.write_bytes(b"a" * 1048575 + "€".encode())
    res = get(client, path.name)
    assert res.text == "a" * 1048575 and res.headers["x-preview-cut"] == "1"
    with path.open("wb") as f:
        f.truncate(21 * 1024**2)
    assert get(client, path.name).status_code == 404
    path.unlink()
    assert get(client, path.name).status_code == 404


def test_link_out(client, tmp_path):
    outside = tmp_path.parent / (tmp_path.name + "-outside.txt")
    outside.write_text("private")
    link = tmp_path / "inside.txt"
    try:
        link.symlink_to(outside)
    except OSError:
        link.hardlink_to(outside)
    assert get(client, link.name).status_code == 404


def test_media(client, tmp_path):
    from app.side_view import CSP
    for name, content, mime in [("demo.html", b"<script></script>", "text/html"),
                                ("x.svg", b"<svg/>", "image/svg+xml"),
                                ("photo.jpeg", b"\xff\xd8\xff\xdb", "image/jpeg"),
                                ("doc.pdf", b"%PDF-1.5", "application/pdf")]:
        (tmp_path / name).write_bytes(content)
        res = get(client, name)
        assert res.content == content and res.headers["content-type"].startswith(mime)
        assert res.headers["x-content-type-options"] == "nosniff"
        if name.endswith(("html", "svg")):
            assert res.headers["content-security-policy"] == CSP


def test_answer_pages(tmp_path):
    from app.side_view import CSP
    db = Database(tmp_path / "page.db")
    db.create_project("Side", str(tmp_path), [], "Test")
    page = "<script>console.log(1)</script>\n"
    fence = chr(96) * 3
    content = f"{fence}html\n{page}{fence}\n{fence}svg\n<svg/>\n{fence}"
    mid = db.add_message(1, "gpt", content, "chat")["id"]
    user = db.add_message(1, "zilla", content, "chat")["id"]
    with TestClient(create_app(db=db, runner=object())) as client:
        path = f"/api/projects/1/side/page/{mid}/"
        res = client.get(path + "0")
        assert res.text == page and res.headers["content-security-policy"] == CSP
        assert "form-action 'none'" in CSP and "allow-same-origin" not in CSP
        svg = client.get(path + "1")
        assert svg.headers["content-type"] == "image/svg+xml" and svg.headers["content-security-policy"] == CSP
        assert client.get(path + "2").status_code == 404
        assert client.get(f"/api/projects/2/side/page/{mid}/0").status_code == 404
        assert client.get(f"/api/projects/1/side/page/{user}/0").status_code == 404


def test_changes_for_build_and_fix(tmp_path):
    from app.runners import RunResult

    root = tmp_path / "project"
    root.mkdir()
    path = root / "menu.md"
    path.write_text("Before\n")

    class Fake:
        def run(self, allow_edits, **kwargs):
            if allow_edits:
                path.write_text("Build\n" if path.read_text() == "Before\n" else "Fix\n")
            return RunResult(True, "Ready\nSCORE: 9/10\nSAFE TO MERGE", "stub")

    db = Database(tmp_path / "project.db")
    db.create_project("Test", str(root), [], "Menu")
    base = "/api/projects/1"
    with TestClient(create_app(db=db, runner=Fake())) as c:
        approval = c.post(base + "/plan").json()["state"]["approvals"][0]["id"]
        change, = c.post(f"{base}/approve/{approval}").json()["state"]["side_changes"]
        assert change["name"] == "menu.md" and change["agent"] == "gemini" and change["question"]
        first, second = c.post(base + "/fix").json()["state"]["side_changes"]
        assert first == change and first["question"] != second["question"]
        for item, lines in ((first, "-Before\n+Build"), (second, "-Build\n+Fix")):
            route = f"/side/change/{item['id']}"
            assert lines in c.get(base + route).json()["patch"]
            response = c.get(base + route + "?plain=true")
            assert lines in response.text and response.headers["content-type"].startswith("text/plain")
            assert c.get("/api/projects/2" + route).status_code == 404
    with TestClient(create_app(db=Database(db.path), runner=Fake())) as c:
        assert c.get(base).json()["side_changes"] == [first, second]


def test_two_simultaneous_page_answers(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from app.runners import RunResult

    both = Barrier(2, timeout=8)

    class Fake:
        def run(self, agent, **kwargs):
            both.wait()
            return RunResult(True, f"<html>{agent}</html>", "stub")

    db = Database(tmp_path / "parallel.db")
    db.create_project("Parallel", str(tmp_path), [], "Menu")
    base = "/api/projects/1"
    with TestClient(create_app(db=db, runner=Fake())) as c, ThreadPoolExecutor(2) as pool:
        jobs = [pool.submit(c.post, base + "/chat/stream",
                            json={"target": agent, "text": "Page for " + agent}) for agent in ("gpt", "claude")]
        for job in jobs:
            assert job.result(15).status_code == 200
        messages = c.get(base).json()["messages"]
        answers = [m for m in messages if m["sender"] in ("claude", "gpt")]
        assert len(answers) == 2
        for answer in answers:
            agent = answer["sender"]
            question = next(m for m in messages if m["id"] == answer["question_id"])
            assert question["content"].endswith(agent)
            page = c.get(f"{base}/side/page/{answer['id']}/0")
            assert page.text == f"<html>{agent}</html>"


def test_ordinary_code_is_not_private(tmp_path):
    from app.side_view import read_project_file
    for name in ("keys.js", "db.py", "tokens.css"):
        (tmp_path / name).write_text("const a = 1")
        assert read_project_file(tmp_path, name)[1] == "const a = 1"
    (tmp_path / "keys.py").write_text("K = 'sk-ant-api03-" + "a1B2" * 24 + "'")
    for name in ("keys.txt", "api_keys.json", "my-password.md", "env.js"):
        (tmp_path / name).write_text("x")
    for name in ("keys.py", "keys.txt", "api_keys.json", "my-password.md", "env.js"):
        with pytest.raises(ValueError):
            read_project_file(tmp_path, name)


def test_the_ais_know_that_they_can_make_a_page():
    from app.chat_sessions import QUICK_CHAT_SYSTEM_PROMPT
    from app.ears import SPOKEN_NOTE
    from app.protocol import QUICK_CHAT_NO_TOOLS_RULE
    for text in (QUICK_CHAT_SYSTEM_PROMPT, QUICK_CHAT_NO_TOOLS_RULE):
        assert "```html" in text and "at the side" in text
    assert "types it in the chat" in SPOKEN_NOTE
