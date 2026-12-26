from __future__ import annotations

from pathlib import Path
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult, FakeGPTAdapter
from app.db import Database
from app.main import create_app
from app.protocol import DEFAULT_SPEAKER, DEFAULT_V02_ROLES, SELF_CHECK_WARNING
from app.runners import CliAgentRunner


class ScriptedAdapter:
    """In-memory deterministic adapter for Claude/Gemini/GPT tests (never calls real models)."""

    def __init__(self, name: str, handler, *, is_fake: bool = False) -> None:
        self.name = name
        self.handler = handler
        self.is_fake = is_fake
        self.calls: list[dict] = []

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        self.calls.append({"role": role, "mode": mode, "model": model, "work_dir": work_dir, "prompt": prompt})
        return self.handler(prompt, role, mode, model, work_dir, session_id)


def _make_demo_runner(
    *,
    gpt_mode: str = "fake",
    claude_fail: bool = False,
    gemini_fail: bool = False,
    gpt_fail: bool = False,
    speaker_fail: bool = False,
    gpt_disagree: bool = False,
    gpt_missing_verdict: bool = False,
    use_real_fake_gpt_adapter: bool = True,
) -> tuple[CliAgentRunner, dict[str, ScriptedAdapter | FakeGPTAdapter]]:
    state = {"claude_reviews": 0, "gpt_reviews": 0}

    def claude_fn(prompt, role, mode, model, work_dir, session_id):
        if claude_fail and role == "chat":
            return AdapterResult(ok=False, text="", model=model, error="claude timed out after 300s")
        if role == "plan":
            return AdapterResult(
                ok=True,
                text="Plan:\n1. Create index.html for Lotus Lane Bakery.\nMISSING: What are Lotus Lane Bakery's hours?",
                usage={"input_tokens": 100, "cache_read_tokens": 400, "output_tokens": 40},
                model=model,
                session_id="c-demo-1",
            )
        if role == "review_build":
            state["claude_reviews"] += 1
            if "â€”" in prompt:
                return AdapterResult(
                    ok=True,
                    text="1. index.html - broken UTF-8 dash - fix encoding\nSCORE: 5/10\nNOT SAFE",
                    usage={"input_tokens": 80, "cache_read_tokens": 500, "output_tokens": 30},
                    model=model,
                    session_id="c-demo-1",
                )
            return AdapterResult(
                ok=True,
                text="REASONS: none\nSCORE: 9/10\nSAFE TO MERGE",
                usage={"input_tokens": 70, "cache_read_tokens": 600, "output_tokens": 25},
                model=model,
                session_id="c-demo-1",
            )
        if role == "speaker_summary":
            if speaker_fail:
                return AdapterResult(ok=False, text="", model=model, error="speaker crashed")
            return AdapterResult(
                ok=True,
                text="We don't agree yet. Claude wants simplicity. Gemini wants warm colours. Please choose a direction.",
                usage={"input_tokens": 50, "cache_read_tokens": 0, "output_tokens": 30},
                model=model,
            )
        return AdapterResult(
            ok=True,
            text="Claude says: keep the menu page simple and fast.",
            usage={"input_tokens": 40, "cache_read_tokens": 100, "output_tokens": 20},
            model=model,
            session_id="c-demo-1",
        )

    def gemini_fn(prompt, role, mode, model, work_dir, session_id):
        if gemini_fail and role == "chat":
            return AdapterResult(ok=False, text="", model=model, error="agy timed out after 300s")
        if role == "build":
            Path(work_dir).mkdir(parents=True, exist_ok=True)
            (Path(work_dir) / "index.html").write_text("<h1>Lotus Lane Bakery â€” Fresh Sourdough</h1>", encoding="utf-8")
            return AdapterResult(
                ok=True,
                text="Built index.html inside project folder.",
                usage={"input_tokens": 90, "cache_read_tokens": 0, "output_tokens": 35},
                model=model,
            )
        if role == "fix":
            (Path(work_dir) / "index.html").write_text("<h1>Lotus Lane Bakery — Fresh Sourdough</h1>", encoding="utf-8")
            return AdapterResult(
                ok=True,
                text="Fixed UTF-8 dash in index.html using both reviews.",
                usage={"input_tokens": 80, "cache_read_tokens": 0, "output_tokens": 30},
                model=model,
            )
        if role == "speaker_summary":
            if speaker_fail:
                return AdapterResult(ok=False, text="", model=model, error="speaker timed out")
            return AdapterResult(
                ok=True,
                text=(
                    "We don't agree yet. Claude wants a simple menu. Gemini suggests warm colours. "
                    "Please pick the theme."
                ),
                usage={"input_tokens": 60, "cache_read_tokens": 0, "output_tokens": 45},
                model=model,
            )
        return AdapterResult(
            ok=True,
            text="Gemini says: use warm bakery colours and big bread photos.",
            usage={"input_tokens": 40, "cache_read_tokens": 0, "output_tokens": 20},
            model=model,
        )

    def gpt_fn(prompt, role, mode, model, work_dir, session_id):
        if gpt_fail and role == "chat":
            return AdapterResult(ok=False, text="", model=model, error="GPT not connected")
        if role == "review_plan":
            return AdapterResult(ok=True, text="Plan looks solid.\nSCORE: 8/10\nREADY TO APPROVE", model=model)
        if role == "review_build":
            state["gpt_reviews"] += 1
            if gpt_missing_verdict:
                return AdapterResult(ok=True, text="Looks great to me, ship it!", model=model)
            if gpt_disagree:
                return AdapterResult(
                    ok=True,
                    text="1. index.html - missing footer hours - add hours\nSCORE: 6/10\nNOT SAFE",
                    model=model,
                )
            return AdapterResult(ok=True, text="REASONS: none\nSCORE: 9/10\nSAFE TO MERGE", model=model)
        return AdapterResult(ok=True, text="GPT says: check accessibility and add a test.", model=model)

    adapters: dict = {
        "claude": ScriptedAdapter("claude", claude_fn),
        "gemini": ScriptedAdapter("gemini", gemini_fn),
        "gpt": FakeGPTAdapter() if use_real_fake_gpt_adapter else ScriptedAdapter("gpt", gpt_fn, is_fake=False),
    }
    reg = AdapterRegistry(adapters=adapters, gpt_mode=gpt_mode)
    return CliAgentRunner(registry=reg), adapters


def test_default_roles_and_self_check_warning_via_api(tmp_path: Path):
    db = Database(tmp_path / "roles.db")
    runner, _ = _make_demo_runner()
    client = TestClient(create_app(db=db, runner=runner))

    r = client.post(
        "/api/projects",
        json={"name": "Real Client App", "folder": str(tmp_path / "app"), "extra_folders": [], "brief": "Build an app."},
    )
    assert r.status_code == 200
    proj = r.json()
    assert proj["roles"] == DEFAULT_V02_ROLES
    assert proj["speaker"] == DEFAULT_SPEAKER == "claude"
    assert proj["role_warnings"] == []

    # Setting builder == checker_1 triggers exact self-check warning
    r2 = client.patch(f"/api/projects/{proj['id']}/settings", json={"builder": "gemini", "checker_1": "gemini"})
    assert r2.status_code == 200
    assert SELF_CHECK_WARNING in r2.json()["state"]["project"]["role_warnings"]

    # Setting builder == checker_2 also triggers exact self-check warning
    r3 = client.patch(f"/api/projects/{proj['id']}/settings", json={"builder": "gpt", "checker_1": "claude", "checker_2": "gpt"})
    assert r3.status_code == 200
    assert SELF_CHECK_WARNING in r3.json()["state"]["project"]["role_warnings"]

    # Fixing roles clears warning
    r4 = client.patch(f"/api/projects/{proj['id']}/settings", json={"builder": "gemini", "checker_1": "claude", "checker_2": "gpt"})
    assert r4.json()["state"]["project"]["role_warnings"] == []


def test_fake_gpt_never_passes_gate_on_real_project_and_shows_label(tmp_path: Path):
    db = Database(tmp_path / "real.db")
    runner, _ = _make_demo_runner(gpt_mode="fake", use_real_fake_gpt_adapter=True)
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="fake"))

    proj_dir = tmp_path / "real-project"
    r = client.post(
        "/api/projects",
        json={"name": "Real Invoice Tool", "folder": str(proj_dir), "extra_folders": [], "brief": "Invoice tool"},
    )
    pid = r.json()["id"]

    r_plan = client.post(f"/api/projects/{pid}/plan")
    assert r_plan.status_code == 200
    # Plan review ran with FakeGPT -> message must clearly show FAKE GPT label
    gpt_msgs = [m for m in r_plan.json()["state"]["messages"] if m["sender"] == "gpt"]
    assert len(gpt_msgs) == 1
    assert "FAKE GPT" in gpt_msgs[0]["content"]
    assert gpt_msgs[0]["model"] == "FAKE GPT"

    # Approve -> build -> fix so files are clean (no UTF-8 bug), then check gate
    ap_id = r_plan.json()["state"]["approvals"][0]["id"]
    client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    r_fix = client.post(f"/api/projects/{pid}/fix")
    assert r_fix.status_code == 200
    gate = r_fix.json()["gate"]

    # Even though Claude says SAFE TO MERGE and FakeGPT outputs SAFE TO MERGE,
    # on a real project with GPT_MODE=fake the gate MUST say "GPT check not done" and stay CLOSED!
    assert gate["passed"] is False
    assert gate["verdict"] == "NOT SAFE"
    assert gate["fake_gpt_blocked"] is True
    assert "GPT check not done" in gate["summary"]
    assert r_fix.json()["state"]["project"]["last_gate"]["passed"] is False


def test_lotus_lane_bakery_demo_full_v02_lifecycle_with_fake_gpt(tmp_path: Path):
    db = Database(tmp_path / "bakery.db")
    runner, adapters = _make_demo_runner(gpt_mode="fake", use_real_fake_gpt_adapter=True)
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="fake"))

    proj_dir = tmp_path / "lotus-lane-bakery"
    r = client.post(
        "/api/projects",
        json={
            "name": "Lotus Lane Bakery",
            "folder": str(proj_dir),
            "extra_folders": [],
            "brief": "Build a warm one-page site for Lotus Lane Bakery (made-up demo data only).",
        },
    )
    assert r.status_code == 200
    pid = r.json()["id"]

    # 1. Plan (Claude) -> Plan Check (GPT FakeGPT) -> pauses for Approve
    r_plan = client.post(f"/api/projects/{pid}/plan")
    assert r_plan.status_code == 200
    st = r_plan.json()["state"]
    assert st["project"]["stage"] == "awaiting_approval"
    assert len(st["missing_cards"]) == 1
    ap_id = st["approvals"][0]["id"]

    # 2. Approve -> Gemini builds (with broken UTF-8 dash) -> Claude + FakeGPT BOTH flag NOT SAFE
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200
    gate1 = r_app.json()["gate"]
    assert gate1["passed"] is False
    assert gate1["verdict"] == "NOT SAFE"
    assert len(gate1["reviews"]) == 2
    assert (proj_dir / "index.html").exists()

    # 3. F Fix loop -> sends BOTH reviews to Gemini -> Gemini fixes -> Claude + FakeGPT BOTH say SAFE TO MERGE!
    r_fix = client.post(f"/api/projects/{pid}/fix")
    assert r_fix.status_code == 200
    gate2 = r_fix.json()["gate"]
    assert gate2["passed"] is True
    assert gate2["verdict"] == "SAFE TO MERGE"
    assert len(gate2["reviews"]) == 2

    # Verify Gemini's fix call actually received both reviews in its prompt
    fix_calls = [c for c in adapters["gemini"].calls if c["role"] == "fix"]
    assert len(fix_calls) == 1
    assert "CLAUDE" in fix_calls[0]["prompt"]
    assert "GPT" in fix_calls[0]["prompt"]


def test_two_of_two_gate_disagree_and_missing_verdict_fail_closed(tmp_path: Path):
    # Case A: Checkers disagree (Claude SAFE, real GPT NOT SAFE) -> side-by-side reasons, NOT SAFE
    db1 = Database(tmp_path / "disagree.db")
    runner1, _ = _make_demo_runner(gpt_mode="codex", use_real_fake_gpt_adapter=False, gpt_disagree=True)
    client1 = TestClient(create_app(db=db1, runner=runner1, gpt_mode="codex"))
    pid1 = client1.post("/api/projects", json={"name": "Site A", "folder": str(tmp_path / "a"), "brief": "Site"}).json()["id"]
    ap1 = client1.post(f"/api/projects/{pid1}/plan").json()["state"]["approvals"][0]["id"]
    client1.post(f"/api/projects/{pid1}/approve/{ap1}?decision=approved")
    r_fix1 = client1.post(f"/api/projects/{pid1}/fix")
    gate1 = r_fix1.json()["gate"]
    assert gate1["passed"] is False
    assert gate1["disagreed"] is True
    assert gate1["reviews"][0]["verdict"] == "SAFE TO MERGE"
    assert gate1["reviews"][1]["verdict"] == "NOT SAFE"
    assert "missing footer hours" in gate1["reviews"][1]["reason"]

    # Case B: Missing verdict line -> fail-closed
    db2 = Database(tmp_path / "missing_v.db")
    runner2, _ = _make_demo_runner(gpt_mode="codex", use_real_fake_gpt_adapter=False, gpt_missing_verdict=True)
    client2 = TestClient(create_app(db=db2, runner=runner2, gpt_mode="codex"))
    pid2 = client2.post("/api/projects", json={"name": "Site B", "folder": str(tmp_path / "b"), "brief": "Site"}).json()["id"]
    ap2 = client2.post(f"/api/projects/{pid2}/plan").json()["state"]["approvals"][0]["id"]
    client2.post(f"/api/projects/{pid2}/approve/{ap2}?decision=approved")
    r_fix2 = client2.post(f"/api/projects/{pid2}/fix")
    gate2 = r_fix2.json()["gate"]
    assert gate2["passed"] is False
    assert gate2["reviews"][1]["verdict"] == "MISSING_VERDICT"


def test_all_chat_default_no_mention_speaker_summary_and_failure_resilience(tmp_path: Path):
    # 1. @all goes to all 3, then speaker writes summary as its own step
    db = Database(tmp_path / "chat1.db")
    runner, adapters = _make_demo_runner(gpt_mode="fake", use_real_fake_gpt_adapter=True)
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="fake"))
    pid = client.post("/api/projects", json={"name": "Team Chat", "folder": str(tmp_path / "c1"), "brief": "Chat"}).json()["id"]

    r = client.post(f"/api/projects/{pid}/chat", json={"text": "What theme should we pick?", "target": "all"})
    assert r.status_code == 200
    body = r.json()
    assert body["target"] == "all"
    assert body["ok"] is True
    assert body["speaker_ok"] is True
    msgs = body["state"]["messages"]
    chat_senders = {m["sender"] for m in msgs if m["kind"] == "chat"}
    assert {"zilla", "claude", "gemini", "gpt"}.issubset(chat_senders)
    summaries = [m for m in msgs if m["kind"] == "speaker_summary"]
    assert len(summaries) == 1
    assert summaries[0]["sender"] == "claude"
    assert summaries[0]["content"].startswith("We don't agree yet.")
    # Verify speaker prompt explicitly instructs never inventing a decision
    sp_calls = [c for c in adapters["claude"].calls if c["role"] == "speaker_summary"]
    assert len(sp_calls) == 1
    prompt = sp_calls[0]["prompt"].lower()
    for rule in ("we don't agree yet", "we decided", "everyone who answered", "90 words",
                 "no headings", "no lists", "first two sentences", "you don't need to do anything.",
                 "not safe", "fake gpt", "costs", "never approve", "do not invent"):
        assert rule in prompt

    # 2. If one AI fails/times out on @all, the other two STILL show and we clearly say which one didn't answer
    db2 = Database(tmp_path / "chat2.db")
    runner2, _ = _make_demo_runner(gpt_mode="fake", claude_fail=True, use_real_fake_gpt_adapter=True)
    client2 = TestClient(create_app(db=db2, runner=runner2, gpt_mode="fake"))
    pid2 = client2.post("/api/projects", json={"name": "Partial Chat", "folder": str(tmp_path / "c2"), "brief": "Chat"}).json()["id"]

    r2 = client2.post(f"/api/projects/{pid2}/chat", json={"text": "Give me ideas", "target": "all"})
    assert r2.status_code == 200
    b2 = r2.json()
    assert b2["ok"] is True
    assert b2["failed_agents"] == ["claude"]
    msgs2 = b2["state"]["messages"]
    assert any(m["sender"] == "gemini" and m["kind"] == "chat" for m in msgs2)
    assert any(m["sender"] == "gpt" and m["kind"] == "chat" for m in msgs2)
    assert any("CLAUDE" in m["content"] and "did not answer" in m["content"].lower() for m in msgs2)
    assert any(m["kind"] == "speaker_summary" for m in msgs2)

    # 3. If the speaker fails, all 3 individual answers STILL show cleanly
    db3 = Database(tmp_path / "chat3.db")
    runner3, _ = _make_demo_runner(gpt_mode="fake", speaker_fail=True, use_real_fake_gpt_adapter=True)
    client3 = TestClient(create_app(db=db3, runner=runner3, gpt_mode="fake"))
    pid3 = client3.post("/api/projects", json={"name": "Speaker Fail", "folder": str(tmp_path / "c3"), "brief": "Chat"}).json()["id"]

    r3 = client3.post(f"/api/projects/{pid3}/chat", json={"text": "Thoughts?", "target": "all"})
    assert r3.status_code == 200
    b3 = r3.json()
    assert b3["ok"] is True
    assert b3["speaker_ok"] is False
    msgs3 = b3["state"]["messages"]
    assert {m["sender"] for m in msgs3 if m["kind"] == "chat"} >= {"claude", "gemini", "gpt"}
    assert any(m["kind"] == "speaker_error" for m in msgs3)
