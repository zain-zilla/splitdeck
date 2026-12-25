from __future__ import annotations

from pathlib import Path
from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app
from app.protocol import choose_model, extract_missing_questions, extract_score, is_secret_path, is_within_allowed_folders
from app.runners import RunResult


class FakeRunner:
    """Deterministic in-memory runner to verify delta turns, gates, scores, and MISSING cards without burning credits."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.review_count = 0

    def run(self, agent, prompt, model, work_dir, allow_edits, session_id="", extra_dirs=None, timeout_sec=300):
        self.calls.append(
            {"agent": agent, "model": model, "allow_edits": allow_edits, "prompt": prompt, "session_id": session_id}
        )
        if agent == "claude" and "PHASE: PLAN" in prompt:
            return RunResult(
                ok=True,
                text="Plan:\n1. Create index.html for Brew & Co.\nMISSING: What are Brew & Co's opening hours?",
                model=model,
                session_id="claude-sess-1",
                input_tokens=100,
                cache_read_tokens=900,
                output_tokens=60,
            )
        if agent == "gemini" and "PHASE: REVIEW PLAN" in prompt:
            return RunResult(
                ok=True,
                text="Plan looks clear.\nMISSING: What is Brew & Co's street address?\nSCORE: 8/10\nREADY TO APPROVE",
                model=model,
            )
        if agent == "claude" and "PHASE: BUILD" in prompt:
            Path(work_dir).mkdir(parents=True, exist_ok=True)
            (Path(work_dir) / "index.html").write_text("<h1>Brew & Co â€” Coffee</h1>", encoding="utf-8")
            return RunResult(
                ok=True,
                text="Created index.html inside project folder.",
                model=model,
                session_id="claude-sess-1",
                input_tokens=80,
                cache_read_tokens=1200,
                output_tokens=50,
            )
        if agent == "gemini" and "PHASE: REVIEW BUILD" in prompt:
            self.review_count += 1
            if self.review_count == 1:
                return RunResult(
                    ok=True,
                    text="1. index.html - broken UTF-8 dash character - fix encoding\nSCORE: 5/10\nNOT SAFE",
                    model=model,
                )
            return RunResult(
                ok=True,
                text="REASONS: none\nSCORE: 8/10\nSAFE TO MERGE",
                model=model,
            )
        if agent == "claude" and "PHASE: FIX" in prompt:
            (Path(work_dir) / "index.html").write_text("<h1>Brew & Co — Coffee</h1>", encoding="utf-8")
            return RunResult(
                ok=True,
                text="Fixed UTF-8 dash in index.html.",
                model=model,
                session_id="claude-sess-1",
                input_tokens=40,
                cache_read_tokens=1400,
                output_tokens=30,
            )
        return RunResult(ok=True, text=f"{agent} reply ok", model=model, session_id=session_id or "sess-chat")


def test_protocol_helpers(tmp_path: Path):
    assert choose_model("claude", "chat", "hi") == "haiku"
    assert choose_model("claude", "plan", "build site") == "sonnet"
    assert choose_model("claude", "plan", "please @opus deep design") == "opus"

    qs = extract_missing_questions("Hello\nMISSING: Opening hours?\n- MISSING: Price list?\nMISSING: opening hours?")
    assert qs == ["Opening hours?", "Price list?"]
    assert extract_score("Looks good.\nSCORE: 8/10\nSAFE TO MERGE") == 8
    assert is_secret_path(r"C:\ai-stack\.env") is True
    assert is_secret_path(r"C:\ai-stack\trio-cg\index.html") is False

    proj = tmp_path / "proj"
    proj.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    assert is_within_allowed_folders(str(proj / "index.html"), str(proj), []) is True
    assert is_within_allowed_folders(str(outside / "x.txt"), str(proj), []) is False


def test_full_trio_lifecycle(tmp_path: Path):
    db = Database(tmp_path / "test.db")
    runner = FakeRunner()
    client = TestClient(create_app(db=db, runner=runner))

    proj_dir = tmp_path / "brew-and-co"
    # 1. Scripted /new uses 0 turns (explicit v0.1 roles: Claude builds, Gemini checks, no checker_2)
    r = client.post(
        "/api/projects",
        json={
            "name": "Brew & Co",
            "folder": str(proj_dir),
            "extra_folders": [],
            "brief": "Build a one-page coffee shop site.",
            "roles": {"planner": "claude", "builder": "claude", "checker_1": "gemini", "checker_2": "none"},
        },
    )
    assert r.status_code == 200
    pid = r.json()["id"]
    assert len(runner.calls) == 0

    # 2. Plan + Gemini Check (both strictly read-only, pauses for Approve, creates 2 MISSING cards)
    r = client.post(f"/api/projects/{pid}/plan")
    assert r.status_code == 200
    st = r.json()["state"]
    assert st["project"]["stage"] == "awaiting_approval"
    assert all(c["allow_edits"] is False for c in runner.calls)
    assert len(st["missing_cards"]) == 2
    assert len(st["approvals"]) == 1
    approval_id = st["approvals"][0]["id"]

    # 3. Answer a MISSING card
    card_id = st["missing_cards"][0]["id"]
    r = client.post(f"/api/projects/{pid}/missing/{card_id}", json={"answer": "7am - 5pm daily"})
    assert r.status_code == 200
    assert r.json()["card"]["resolved"] == 1

    # 4. Approve plan -> Claude builds (allow_edits=True) -> Gemini reviews (5/10, read-only)
    r = client.post(f"/api/projects/{pid}/approve/{approval_id}?decision=approved")
    assert r.status_code == 200
    st = r.json()["state"]
    assert st["project"]["stage"] == "reviewed"
    assert st["project"]["last_review_score"] == 5
    assert (proj_dir / "index.html").exists()

    # 5. Press F (fix loop) -> Claude fixes with delta-only prompt -> Gemini re-checks (8/10)
    r = client.post(f"/api/projects/{pid}/fix")
    assert r.status_code == 200
    st = r.json()["state"]
    assert st["project"]["last_review_score"] == 8
    # Verify real delta savings and prompt cache tracking
    assert st["stats"]["total_turns"] == 6
    assert st["stats"]["delta_chars"] < st["stats"]["full_chars"]
    assert st["stats"]["context_savings_pct"] > 0
    assert st["stats"]["by_agent"]["claude"]["cache_hit_pct"] > 80

    # 6. Folder boundary guard + secrets block
    r_sec = client.post(f"/api/projects/{pid}/boundary-check", json={"path": str(proj_dir / ".env")})
    assert r_sec.json()["blocked_secret"] is True
    r_out = client.post(f"/api/projects/{pid}/boundary-check", json={"path": str(tmp_path / "other")})
    assert r_out.json()["allowed"] is False
    assert r_out.json()["approval"]["kind"] == "folder_boundary"

    # 7. Parallel @both chat (both read-only)
    before = len(runner.calls)
    r_both = client.post(f"/api/projects/{pid}/chat", json={"text": "Quick summary?", "target": "both"})
    assert r_both.status_code == 200
    assert len(runner.calls) == before + 2
    assert all(c["allow_edits"] is False for c in runner.calls[before:])
