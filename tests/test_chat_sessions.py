from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from app.adapters import AdapterResult
from app.chat_sessions import ChatSessionPool, ChatTurnResult


class FakePersistentWorker:
    """In-memory persistent worker that remembers turns until killed/crashed/restarted."""

    def __init__(self, agent: str, model: str, *, fail_on_turn: int | None = None, slow_chunks: list[str] | None = None, block_event: threading.Event | None = None) -> None:
        self.agent = agent
        self.model = model
        self.alive = True
        self.closed = False
        self.fail_on_turn = fail_on_turn
        self.slow_chunks = slow_chunks or ["Hello ", "from ", agent]
        self.block_event = block_event
        self.history: list[str] = []
        self.turn_count = 0

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def start(self) -> None:
        self.alive = True

    def send_turn(self, prompt: str, *, on_delta=None, cancel_event: threading.Event | None = None) -> ChatTurnResult:
        self.turn_count += 1
        if self.fail_on_turn == self.turn_count:
            self.alive = False
            raise RuntimeError(f"{self.agent} process died")

        t0 = time.perf_counter()
        self.history.append(prompt)
        parts: list[str] = []
        first_ms = None
        for ch in self.slow_chunks:
            if self.block_event is not None:
                while not self.block_event.is_set():
                    if cancel_event and cancel_event.is_set():
                        self.alive = False
                        return ChatTurnResult(ok=False, text="", model=self.model, stopped=True, total_ms=int((time.perf_counter() - t0) * 1000))
                    time.sleep(0.01)
            if cancel_event and cancel_event.is_set():
                self.alive = False
                return ChatTurnResult(ok=False, text="", model=self.model, stopped=True, total_ms=int((time.perf_counter() - t0) * 1000))
            if first_ms is None:
                first_ms = max(1, int((time.perf_counter() - t0) * 1000))
            parts.append(ch)
            if on_delta:
                on_delta(ch)

        return ChatTurnResult(
            ok=True,
            text="".join(parts),
            model=self.model,
            usage={"input_tokens": 50, "cache_read_tokens": 20, "output_tokens": 10},
            first_word_ms=first_ms,
            total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
        )

    def cancel_active(self) -> None:
        self.alive = False

    def close(self) -> None:
        self.closed = True
        self.alive = False


def test_pool_keeps_one_worker_per_project_and_ai_restarts_with_recap_on_death_and_model_change(tmp_path: Path):
    created: list[FakePersistentWorker] = []

    def factory(agent: str, model: str, system_prompt: str):
        w = FakePersistentWorker(agent, model)
        created.append(w)
        return w

    pool = ChatSessionPool(worker_factory=factory, idle_timeout_sec=60.0)
    proj_dir = str(tmp_path)
    try:
        # Warm starts worker WITHOUT sending any message!
        pool.warm(1, "gpt", "gpt-default")
        assert len(created) == 1
        assert created[0].turn_count == 0

        # Turn 1 (first real turn on newly warmed worker) MUST request recap=True
        recap_flags = []
        deltas = []
        r1 = pool.send_chat(
            1,
            "gpt",
            "gpt-default",
            lambda needs_recap: (recap_flags.append(needs_recap) or f"recap={needs_recap} mango"),
            work_dir=proj_dir,
            project_folder=proj_dir,
            on_delta=deltas.append,
        )
        assert r1.ok is True
        assert recap_flags == [True]
        assert deltas == ["Hello ", "from ", "gpt"]
        assert r1.first_word_ms is not None and r1.total_ms >= r1.first_word_ms

        # Turn 2 on SAME project & SAME model reuses live worker -> needs_recap=False!
        r2 = pool.send_chat(
            1,
            "gpt",
            "gpt-default",
            lambda needs_recap: (recap_flags.append(needs_recap) or f"recap={needs_recap} follow-up"),
            work_dir=proj_dir,
            project_folder=proj_dir,
        )
        assert r2.ok is True
        assert recap_flags == [True, False]
        assert len(created) == 1

        # Project 2 gets its OWN separate worker (projects never mix!)
        r_p2 = pool.send_chat(
            2,
            "gpt",
            "gpt-default",
            lambda needs_recap: f"p2 recap={needs_recap}",
            work_dir=proj_dir,
            project_folder=proj_dir,
        )
        assert r_p2.ok is True
        assert len(created) == 2

        # Simulate worker death on project 1 -> auto-restarts AND sends recap=True!
        created[0].alive = False
        r3 = pool.send_chat(
            1,
            "gpt",
            "gpt-default",
            lambda needs_recap: (recap_flags.append(needs_recap) or f"recap={needs_recap} after death"),
            work_dir=proj_dir,
            project_folder=proj_dir,
        )
        assert r3.ok is True
        assert recap_flags[-1] is True
        assert len(created) == 3

        # Model change (e.g. haiku -> sonnet) restarts worker AND sends recap=True!
        r4 = pool.send_chat(
            1,
            "gpt",
            "gpt-large",
            lambda needs_recap: (recap_flags.append(needs_recap) or f"recap={needs_recap} model changed"),
            work_dir=proj_dir,
            project_folder=proj_dir,
        )
        assert r4.ok is True
        assert recap_flags[-1] is True
        assert created[2].closed is True
        assert len(created) == 4
    finally:
        pool.close_all()
        assert all(w.closed for w in created)


def test_pool_enforces_guards_idle_timeout_and_fallback(tmp_path: Path):
    created: list[FakePersistentWorker] = []

    def factory(agent: str, model: str, system_prompt: str):
        w = FakePersistentWorker(agent, model, fail_on_turn=1 if agent == "gemini" else None)
        created.append(w)
        return w

    pool = ChatSessionPool(worker_factory=factory, idle_timeout_sec=0.15)
    proj_dir = str(tmp_path)
    try:
        # 1. Secret material in prompt is blocked by check_adapter_guards BEFORE spawning any worker!
        r_sec = pool.send_chat(
            1,
            "claude",
            "haiku",
            lambda needs_recap: "Here is key sk-proj-abcdefghijklmnopqrstuvwxyz123456",
            work_dir=proj_dir,
            project_folder=proj_dir,
        )
        assert r_sec.ok is False
        assert "Guard blocked" in r_sec.error
        assert len(created) == 0

        # 2. Falling back to one-shot when persistent worker crashes -> fallback receives recap=True!
        fb_prompts = []
        r_fb = pool.send_chat(
            1,
            "gemini",
            "gemini-default",
            lambda needs_recap: f"recap={needs_recap} hello",
            work_dir=proj_dir,
            project_folder=proj_dir,
            fallback_fn=lambda p: (fb_prompts.append(p) or AdapterResult(ok=True, text="fallback ok", model="gemini-default")),
        )
        assert r_fb.ok is True
        assert r_fb.text == "fallback ok"
        assert fb_prompts and "recap=True" in fb_prompts[-1]

        # 3. Idle timeout closes inactive worker automatically
        pool.send_chat(1, "claude", "haiku", lambda nr: "hi", work_dir=proj_dir, project_folder=proj_dir)
        claude_w = [w for w in created if w.agent == "claude"][0]
        assert claude_w.closed is False
        time.sleep(0.35)
        pool.reap_idle()
        assert claude_w.closed is True
    finally:
        pool.close_all()


def test_windows_job_object_kills_children_when_server_hard_killed(tmp_path: Path):
    """Real Windows test: hard-kill parent server (no shutdown code runs) -> grandchild MUST die automatically."""
    if os.name != "nt":
        pytest.skip("Windows Job Object test requires Windows")
    import _winapi

    pid_file = tmp_path / "child.pid"
    parent_script = tmp_path / "fake_server.py"
    parent_script.write_text(
        f"""
import subprocess, sys, time
from pathlib import Path
from app.win_job import WindowsJobObject

job = WindowsJobObject()
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
job.assign_process(child)
Path({str(pid_file)!r}).write_text(str(child.pid), encoding="utf-8")
time.sleep(30)
""",
        encoding="utf-8",
    )

    repo_root = str(Path(__file__).resolve().parent.parent)
    env = dict(os.environ)
    env["PYTHONPATH"] = repo_root
    parent = subprocess.Popen([sys.executable, str(parent_script)], env=env)
    child_pid = None
    try:
        deadline = time.time() + 5.0
        while time.time() < deadline and not pid_file.exists():
            time.sleep(0.05)
        assert pid_file.exists(), "Fake server did not spawn child in time"
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())

        # Hard-kill parent (TerminateProcess — shutdown handlers CANNOT run!)
        parent.kill()
        parent.wait(timeout=5)

        # Verify child died automatically via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE!
        dead = False
        deadline = time.time() + 4.0
        while time.time() < deadline:
            try:
                h = _winapi.OpenProcess(0x00100000, False, child_pid)
            except OSError as exc:
                if exc.winerror == 87:
                    dead = True
                    break
                raise
            try:
                if _winapi.WaitForSingleObject(h, 100) == 0:
                    dead = True
                    break
            finally:
                _winapi.CloseHandle(h)
            time.sleep(0.05)
        assert dead is True, f"Child process {child_pid} survived parent hard-kill!"
    finally:
        if parent.poll() is None:
            parent.kill()
        if child_pid is not None:
            try:
                subprocess.run(
                    ["taskkill.exe", "/PID", str(child_pid), "/F"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                )
            except Exception:
                pass
