import io
import json
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi.testclient import TestClient

from app.adapters import ClaudeAdapter
from app.chat_sessions import ClaudeChatWorker
from app.db import Database
from app.main import create_app
from app.models_catalog import (ModelCatalogCache, extract_claude_reported_model,
                                parse_agy_models_output, parse_codex_model_list,
                                resolve_model_and_effort)


def test_assistant_wins_over_helper_in_all_claude_paths():
    events = [{"type":"assistant", "message":{"model":"opus"}},
              {"type":"result", "result":"ok", "modelUsage":{"haiku":{}, "opus":{}}}]
    stream = list(map(json.dumps, events))
    parsed = ClaudeAdapter._parse_claude_output("\n".join(stream), model="sonnet", session_id="", duration_ms=1)
    worker = ClaudeChatWorker("sonnet", "")
    worker._proc = SimpleNamespace(stdin=io.StringIO(), poll=lambda: None)
    worker.is_alive = lambda: True
    for line in stream:
        worker._line_q.put(line)
    reply = worker.send_turn("test", timeout_sec=1)
    assert [parsed.model, reply.model, extract_claude_reported_model(events)] == ["opus"] * 3
    assert not extract_claude_reported_model(events[1:])
    assert extract_claude_reported_model([{"type":"result","modelUsage":{"opus":{}}}]) == "opus"


def test_saved_gemini_slug_survives_cold_start(tmp_path):
    db = Database(tmp_path / "test.db")
    db.create_project("Test", str(tmp_path), [], "Test")
    cache = ModelCatalogCache()
    cache._gemini = parse_agy_models_output("gemini-4-neon-high\tGemini Neon (High)")
    client = TestClient(create_app(db=db, runner=object(), model_catalog=cache))
    prefs = {"gemini":{"model":"gemini-4-neon","strength":"high"}}
    assert client.patch("/api/projects/1/settings", json={"model_prefs":prefs}).is_success
    saved = db.get_project(1)["model_prefs"]
    assert saved["gemini"]["slug"] == "gemini-4-neon-high"
    assert resolve_model_and_effort("gemini","chat","hi",saved,{}) == ("gemini-4-neon-high","")
    assert resolve_model_and_effort("gemini","chat","hi",prefs,{}) == ("gemini-4-neon-high","")


def test_retry_missing_catalog_only(tmp_path):
    import time
    fetch = Mock(side_effect=[[], [{"id":"neon"}]])
    other = Mock(return_value=[{"id":"astra"}])
    cache = ModelCatalogCache(gpt_mode="codex", gemini_fetcher=fetch, gpt_fetcher=other, auto_fetch=True)
    client = TestClient(create_app(db=Database(tmp_path / "db"), runner=object(), model_catalog=cache))
    for attempt in range(2):
        if attempt:
            client.get("/api/models?retry=true")
        for _ in range(100):
            if not cache.get_catalog()["loading"]:
                break
            time.sleep(.01)
    assert cache.get_catalog()["gemini"] == [{"id":"neon"}]
    assert other.call_count == 1


def test_only_selectable_efforts_are_exposed():
    efforts = [{"reasoningEffort":s} for s in ["low","persistent","unknown","max","ultra"]]
    models = parse_codex_model_list({"data":[{"id":"test","supportedReasoningEfforts":efforts}]})
    assert models[0]["strengths"] == ["low","max","ultra"]


def test_explicit_model_never_receives_unsupported_effort():
    catalog = {"gpt":[{"id":"sample", "strengths":["medium"]}]}
    prefs = {"gpt":{"model":"sample","strength":"auto"}}
    assert resolve_model_and_effort("gpt","chat","hi",prefs,catalog,is_persistent_chat=True) == ("sample","")
