import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from app.models_catalog import (ModelCatalogCache, claude_models_catalog,
                                resolve_model_and_effort, smart_strength)
from app.web import plan_search
from test_part_d_models import RecordingRunner
from test_settings_page import _find_browser, _start_test_server

LEVELS = ["low", "medium", "high"]
CATALOG = {
    "claude": claude_models_catalog(),
    "gemini": [{"id": "gemini-4-neon", "slug_by_strength": {
        level: "gemini-4-neon-" + level for level in LEVELS}}],
    "gpt": [{"id": "sample", "is_default": True, "strengths": LEVELS}],
}


def window(label="weekly", left=24):
    return {"status": "ok", "label": label, "percent_left": left}


@pytest.mark.parametrize("phase, text, level", [
    ("chat", "x" * 160, "low"), ("chat", "x" * 161, "medium"),
    *[(job, "x" * 300, "low") for job in
      ("speaker_summary", "summary", "coach_explain", "coach_where", "web", "web_context")],
    *[(job, "", "medium") for job in ("plan", "review_plan", "build", "fix")],
    ("review_build", "", "high"),
    *[("chat", word, "high") for word in
      ("security", "passwords", "credentials", "payment details", "refunds", "moving money",
       "Remove the old database", "Wipe my laptop", "Force push to main",
       "Delete all files in this folder", "Is it safe to share my password?",
       "Send 500 euro to this account", "This is a hard bug", "delete data", "delete a database",
       "delete an account", "delete a branch", "delete a project", "Is it safe to proceed?")],
    *[("chat", question, "low") for question in
      ("How much does a Boss RC-5 cost?", "Pay attention to the kick drum",
       "What is a good secret chord?", "How do I delete a loop on my RC-5?",
       "money", "paid", "safe", "safely", "costs")],
    *[(job, "delete files", "low") for job in
      ("speaker_summary", "summary", "coach_explain", "coach_where", "web", "web_context")],
    *[(job, "delete files", "high") for job in ("plan", "build", "fix")],
])
def test_job_matrix(phase, text, level):
    index = LEVELS.index(level)
    for mode, delta in [("balanced", 0), ("save", -1), ("best", 1)]:
        adjusted = 2 if index == 2 else max(0, index + delta)
        for label in ("5-hour", "weekly"):
            for left in (0, 24, 25, 90):
                expected = 0 if adjusted == 1 and left < 25 else adjusted
                assert smart_strength(phase, text, mode, [window(label, left)])[0] == LEVELS[expected]


@pytest.mark.parametrize("level", LEVELS)
def test_auto_commands(level):
    def command(agent, catalog=CATALOG):
        return resolve_model_and_effort(agent, "chat", "hello", {}, catalog, decision=(level, "test"))

    assert command("claude") == ("haiku" if level == "low" else "sonnet", "high" if level == "high" else "")
    assert command("gemini") == ("gemini-4-neon-" + level, "")
    assert command("gpt") == ("gpt-default", level)
    assert command("gpt", {}) == ("gpt-default", "")
    assert command("gemini", {}) == ("gemini-default", "")
    assert command("claude", {}) == ("haiku" if level == "low" else "sonnet", "")
    assert command("gpt", {"gpt": [{"id": "x", "strengths": ["max"]}]}) == ("gpt-default", "")


def test_search_fillers():
    assert plan_search("README file in this project looper price", {}, None)[1] == "looper price"
    assert not plan_search("README file in this project", {}, None)[1]


class Usage:
    def get_gemini_limits(self):
        return {"windows": [window("5-hour", 85), window()]}

    def get_gpt_limits(self):
        return {"windows": [window("5-hour", 75)]}


@pytest.fixture
def deck(tmp_path):
    db = Database(tmp_path / "test.db")
    db.create_project("Test", str(tmp_path), [], "Demo")
    runner = RecordingRunner()
    cache = ModelCatalogCache()
    cache._gemini = CATALOG["gemini"]
    cache._gpt = CATALOG["gpt"]
    app = create_app(db=db, runner=runner, usage_provider=Usage(), model_catalog=cache,
                     env_path=tmp_path / "no-voice-config", voice_opener=pytest.fail)
    return db, app, runner


def test_project_usage_and_retry(deck):
    db, app, runner = deck
    client = TestClient(app)
    base = "/api/projects/1"
    client.get("/api/usage").raise_for_status()
    assert client.get(base).json()["project"]["strength_mode"] == "balanced"
    client.patch(base + "/settings", json={"strength_mode": "best"}).raise_for_status()
    assert client.get(base).json()["project"]["strength_mode"] == "best"
    for previous, level in [(None, "low"), ("low", "medium"), ("medium", "high")]:
        client.post(base + "/chat", json={"text": "hello", "target": "gemini",
                                         "stronger_from": previous}).raise_for_status()
        assert runner.calls[-1]["model"] == "gemini-4-neon-" + level
        assert db.get_messages(1)[-1]["auto_info"]["level"] == level
    assert client.post(base + "/chat", json={"text": "hello", "stronger_from": "high"}).status_code == 422


def test_smart_browser(deck, tmp_path):
    browser = _find_browser()
    if not browser or not shutil.which("node"):
        pytest.skip("Requires Chrome or Edge and Node")
    db, app, runner = deck
    for _ in range(10):
        db.add_message(1, "zilla", "Hello")
        db.add_message(1, "gpt", "A short answer.", used_auto=True,
                       auto_info={"question": "Hello", "level": "low", "label": "Low, short question"})
    server, thread, url = _start_test_server(app)
    try:
        subprocess.run(["node", str(Path(__file__).with_name("test_settings_page.js")), browser,
                        str(tmp_path / "profile"), url, "smart"], timeout=55, check=True)
        assert [call["effort"] for call in runner.calls] == ["medium", "high"]
    finally:
        server.should_exit = True
        thread.join(timeout=5)
