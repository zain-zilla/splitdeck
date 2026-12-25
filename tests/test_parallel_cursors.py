from __future__ import annotations

import threading
import time
from pathlib import Path
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner


class StaggeredAdapter:
    """Deliberately replies at different speeds to expose parallel cursor race bugs."""

    def __init__(self, name: str, delay_sec: float, reply_prefix: str) -> None:
        self.name = name
        self.delay_sec = delay_sec
        self.reply_prefix = reply_prefix
        self.is_fake = False
        self.calls: list[dict] = []
        self._lock = threading.Lock()
        self._count = 0

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        # Stagger only on the first turn of each role so faster AIs save their DB message
        # while slower AIs are still running.
        with self._lock:
            self._count += 1
            n = self._count
            self.calls.append({"role": role, "prompt": prompt, "n": n})

        if self.delay_sec > 0:
            time.sleep(self.delay_sec)

        if role == "speaker_summary":
            return AdapterResult(
                ok=True,
                text="What each said: all replied.\nDisagreements: none.\nDecided: nothing decided yet.\nNext: continue.",
                model=model or self.name,
            )
        if role == "build":
            Path(work_dir).mkdir(parents=True, exist_ok=True)
            (Path(work_dir) / "app.py").write_text("x = 1\n", encoding="utf-8")
            return AdapterResult(ok=True, text="Built app.py", model=model or self.name, session_id=f"{self.name}-sess-1")
        if role == "fix":
            (Path(work_dir) / "app.py").write_text("x = 2\n", encoding="utf-8")
            return AdapterResult(ok=True, text="Fixed app.py", model=model or self.name, session_id=f"{self.name}-sess-1")
        if role == "review_build":
            tag = f"{self.reply_prefix}_REVIEW_{n}"
            verdict = "NOT SAFE" if n == 1 else "SAFE TO MERGE"
            return AdapterResult(ok=True, text=f"{tag}\nSCORE: 7/10\n{verdict}", model=model or self.name, session_id=f"{self.name}-sess-1")
        if role == "plan":
            return AdapterResult(ok=True, text="Plan: create app.py", model=model or self.name, session_id=f"{self.name}-sess-1")
        if role == "review_plan":
            return AdapterResult(ok=True, text="Plan ok\nSCORE: 8/10\nREADY TO APPROVE", model=model or self.name, session_id=f"{self.name}-sess-1")

        return AdapterResult(
            ok=True,
            text=f"{self.reply_prefix}_TURN_{n}",
            model=model or self.name,
            session_id=f"{self.name}-sess-1",
        )


def test_parallel_all_turns_each_ai_sees_both_other_ais_first_answers(tmp_path: Path):
    # Different reply speeds: gpt finishes first (0.01s), gemini second (0.08s), claude last (0.16s).
    adapters = {
        "claude": StaggeredAdapter("claude", delay_sec=0.16, reply_prefix="CLAUDE_ANS"),
        "gemini": StaggeredAdapter("gemini", delay_sec=0.08, reply_prefix="GEMINI_ANS"),
        "gpt": StaggeredAdapter("gpt", delay_sec=0.01, reply_prefix="GPT_ANS"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    db = Database(tmp_path / "parallel_all.db")
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex"))

    pid = client.post(
        "/api/projects",
        json={"name": "Parallel Chat", "folder": str(tmp_path / "p1"), "brief": "Discuss design."},
    ).json()["id"]

    # Turn 1 (@all)
    r1 = client.post(f"/api/projects/{pid}/chat", json={"text": "First question for everyone", "target": "all"})
    assert r1.status_code == 200

    # Turn 2 (@all)
    r2 = client.post(f"/api/projects/{pid}/chat", json={"text": "Second question based on everyone's replies", "target": "all"})
    assert r2.status_code == 200

    claude_chat_calls = [c for c in adapters["claude"].calls if c["role"] == "chat"]
    gemini_chat_calls = [c for c in adapters["gemini"].calls if c["role"] == "chat"]
    gpt_chat_calls = [c for c in adapters["gpt"].calls if c["role"] == "chat"]
    assert len(claude_chat_calls) == 2
    assert len(gemini_chat_calls) == 2
    assert len(gpt_chat_calls) == 2

    # Each AI's second prompt MUST contain BOTH other AIs' first answers,
    # and MUST NOT re-include its own first answer in the delta block.
    claude_p2 = claude_chat_calls[1]["prompt"]
    assert "GEMINI_ANS_TURN_1" in claude_p2
    assert "GPT_ANS_TURN_1" in claude_p2
    assert "CLAUDE_ANS_TURN_1" not in claude_p2

    gemini_p2 = gemini_chat_calls[1]["prompt"]
    assert "CLAUDE_ANS_TURN_1" in gemini_p2
    assert "GPT_ANS_TURN_1" in gemini_p2
    assert "GEMINI_ANS_TURN_1" not in gemini_p2

    gpt_p2 = gpt_chat_calls[1]["prompt"]
    assert "CLAUDE_ANS_TURN_1" in gpt_p2
    assert "GEMINI_ANS_TURN_1" in gpt_p2
    assert "GPT_ANS_TURN_1" not in gpt_p2


def test_parallel_checkers_second_review_sees_other_checkers_first_review(tmp_path: Path):
    # Default v0.2 checkers are claude (slow: 0.14s) and gpt (fast: 0.01s).
    adapters = {
        "claude": StaggeredAdapter("claude", delay_sec=0.14, reply_prefix="CLAUDE_CHK"),
        "gemini": StaggeredAdapter("gemini", delay_sec=0.01, reply_prefix="GEMINI_BLD"),
        "gpt": StaggeredAdapter("gpt", delay_sec=0.01, reply_prefix="GPT_CHK"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    db = Database(tmp_path / "parallel_chk.db")
    client = TestClient(create_app(db=db, runner=runner, gpt_mode="codex"))

    pid = client.post(
        "/api/projects",
        json={"name": "Parallel Checkers", "folder": str(tmp_path / "p2"), "brief": "Build app.py"},
    ).json()["id"]

    ap_id = client.post(f"/api/projects/{pid}/plan").json()["state"]["approvals"][0]["id"]
    # Round 1: build + parallel review_build (claude + gpt)
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200

    # Round 2: F fix loop + parallel review_build (claude + gpt)
    r_fix = client.post(f"/api/projects/{pid}/fix")
    assert r_fix.status_code == 200

    claude_revs = [c for c in adapters["claude"].calls if c["role"] == "review_build"]
    gpt_revs = [c for c in adapters["gpt"].calls if c["role"] == "review_build"]
    assert len(claude_revs) == 2
    assert len(gpt_revs) == 2

    # Even though claude finished AFTER gpt in round 1, claude's round 2 prompt MUST include gpt's round 1 review!
    assert "GPT_CHK_REVIEW_" in claude_revs[1]["prompt"]
    assert "CLAUDE_CHK_REVIEW_" not in claude_revs[1]["prompt"]

    # And gpt's round 2 prompt MUST include claude's round 1 review!
    assert "CLAUDE_CHK_REVIEW_" in gpt_revs[1]["prompt"]
    assert "GPT_CHK_REVIEW_" not in gpt_revs[1]["prompt"]
