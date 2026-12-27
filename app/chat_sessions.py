from __future__ import annotations

from collections import deque
import re
import inspect
import json
import os
import queue
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from app.adapters import (
    AdapterResult,
    check_adapter_guards,
    empty_usage,
    extract_claude_reported_model,
    is_codex_auth_error,
    sanitized_subprocess_env,
)
from app.protocol import QUICK_CHAT_NO_TOOLS_RULE, contains_secret_material
from app.shared_files import claude_blocks, codex_inputs
from app.win_job import WindowsJobObject, reap_process_tree

DEFAULT_IDLE_TIMEOUT_SEC = 600.0  # 10 minutes

QUICK_CHAT_SYSTEM_PROMPT = (
    "You are an AI assistant working inside SplitDeck read-only chat with Zilla.\n"
    "RULES:\n"
    "1. Read-only chat: do NOT edit files or run commands.\n"
    "2. NEVER invent facts, prices, addresses, opening hours, URLs, or personal details not given by Zilla.\n"
    "   If you need a fact from Zilla, just ask plainly in your answer.\n"
    "3. Never read, print, or touch .env files, passwords, or API keys.\n"
    f"{QUICK_CHAT_NO_TOOLS_RULE}"
    "5. Keep answers concise, structured, and plain English."
)


@dataclass
class ChatTurnResult:
    ok: bool
    text: str
    model: str
    strength: str = ""
    usage: dict[str, int] = field(default_factory=empty_usage)
    session_id: str = ""
    first_word_ms: int | None = None
    total_ms: int = 0
    error: str = ""
    is_fake: bool = False
    stopped: bool = False
    rate_limit_info: dict[str, Any] | None = None
    used_recap: bool = False


class PersistentChatWorker(Protocol):
    agent: str
    model: str

    def is_alive(self) -> bool: ...
    def start(self) -> None: ...
    def send_turn(
        self,
        prompt: str,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> ChatTurnResult: ...
    def cancel_active(self) -> None: ...
    def close(self) -> None: ...


def _popen_kwargs(cwd: str) -> dict[str, Any]:
    kw: dict[str, Any] = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "cwd": cwd,
        "env": sanitized_subprocess_env(),
    }
    if os.name == "nt":
        kw["creationflags"] = subprocess.CREATE_NO_WINDOW
    return kw


def _extract_claude_delta(ev: dict[str, Any]) -> str:
    t = ev.get("type")
    if t == "stream_event":
        inner = ev.get("event") or {}
        if inner.get("type") == "content_block_delta":
            delta = inner.get("delta") or {}
            if delta.get("type") == "text_delta" and delta.get("text"):
                return str(delta["text"])
    if t == "content_block_delta":
        delta = ev.get("delta") or {}
        if delta.get("text"):
            return str(delta["text"])
    return ""


def _drain_errors(proc: subprocess.Popen[str]) -> deque[str]:
    tail: deque[str] = deque(maxlen=5)

    def drain() -> None:
        stream = proc.stderr
        if stream:
            for line in stream:
                if contains_secret_material(line) or re.search(
                    r"(?i)key|token|password|secret|authorization|bearer|credential|sk-|[a-z0-9_+/=-]{24,}", line
                ):
                    tail.append("[redacted]")
                else:
                    tail.append(line.strip()[:200])

    threading.Thread(target=drain, daemon=True).start()
    return tail


class ClaudeChatWorker:
    """
    Kept-open Claude read-only chat process (`--input-format stream-json --output-format stream-json
    --verbose --include-partial-messages --safe-mode --strict-mcp-config --tools ""`).
    """

    def __init__(self, model: str, system_prompt: str, job: WindowsJobObject | None = None, *, effort: str = "") -> None:
        self.agent = "claude"
        self.model = model or "haiku"
        self.effort = (effort or "").strip().lower()
        self._reported_model = ""
        self.system_prompt = system_prompt
        self._job = job
        self._proc: subprocess.Popen[str] | None = None
        self._temp = tempfile.TemporaryDirectory(prefix="splitdeck-chat-claude-", ignore_cleanup_errors=True)
        self._ro_dir = self._temp.name
        self._line_q: queue.Queue[str | None] = queue.Queue()
        self._reader_thread: threading.Thread | None = None

    def is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def start(self) -> None:
        if self.is_alive():
            return
        exe = shutil.which("claude")
        if not exe:
            raise RuntimeError("claude CLI not found on PATH")
        cmd = [
            exe,
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--settings", '{"outputStyle":"default"}',
            "--include-partial-messages",
            "--permission-mode",
            "plan",
            "--disable-slash-commands",
            "--safe-mode",
            "--strict-mcp-config",
            "--tools",
            "",
            "--system-prompt",
            self.system_prompt,
        ]
        if self.model:
            cmd.extend(["--model", self.model])
        if self.effort:
            cmd.extend(["--effort", self.effort])
        self._line_q = queue.Queue()
        self._proc = subprocess.Popen(cmd, **_popen_kwargs(self._ro_dir))
        self._errors = _drain_errors(self._proc)
        if self._job:
            self._job.assign_process(self._proc)

        proc_ref = self._proc
        q_ref = self._line_q

        def _pump() -> None:
            try:
                if proc_ref.stdout:
                    for line in proc_ref.stdout:
                        q_ref.put(line)
            finally:
                q_ref.put(None)

        self._reader_thread = threading.Thread(target=_pump, daemon=True)
        self._reader_thread.start()

    def send_turn(
        self,
        prompt: str,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        files: list[dict] | None = None,
        timeout_sec: float = 180.0,
    ) -> ChatTurnResult:
        if not self.is_alive():
            self.start()
        assert self._proc is not None and self._proc.stdin is not None
        payload = {"type": "user", "message": {"role": "user", "content": [*claude_blocks(files or []), {"type": "text", "text": prompt}]}}
        t0 = time.perf_counter()
        self._proc.stdin.write(json.dumps(payload) + "\n")
        self._proc.stdin.flush()

        chunks: list[str] = []
        first_ms: int | None = None
        rate_limit_event: dict[str, Any] | None = None
        session_id = ""
        usage = empty_usage()
        final_text = ""
        assistant_model = ""
        deadline = t0 + timeout_sec

        while True:
            if cancel_event and cancel_event.is_set():
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    stopped=True,
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            rem = deadline - time.perf_counter()
            if rem <= 0:
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    error=f"claude chat timed out after {int(timeout_sec)}s",
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            try:
                line = self._line_q.get(timeout=min(0.1, rem))
            except queue.Empty:
                continue
            if line is None:
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    error="claude chat process exited unexpectedly: " + " | ".join(self._errors),
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            s = line.strip()
            if not s:
                continue
            try:
                ev = json.loads(s)
            except json.JSONDecodeError:
                continue
            if not isinstance(ev, dict):
                continue
            et = ev.get("type")
            if et == "system" and ev.get("model"):
                self._reported_model = str(ev["model"])
            elif et == "assistant":
                msg = ev.get("message")
                if isinstance(msg, dict) and msg.get("model"):
                    assistant_model = str(msg["model"])
            if et == "rate_limit_event":
                rate_limit_event = {
                    "written_at": ev.get("written_at"),
                    "rate_limit_info": ev.get("rate_limit_info") if isinstance(ev.get("rate_limit_info"), dict) else {},
                }
            chunk = _extract_claude_delta(ev)
            if chunk:
                if first_ms is None:
                    first_ms = max(1, int((time.perf_counter() - t0) * 1000))
                chunks.append(chunk)
                if on_delta:
                    on_delta(chunk)
            if et == "result":
                reported = assistant_model or extract_claude_reported_model([ev], self._reported_model)
                if ev.get("is_error"):
                    err_txt = str(ev.get("result") or "claude returned error").strip()
                    return ChatTurnResult(
                        ok=False,
                        text="",
                        model=reported or self.model,
                        strength=self.effort,
                        error=err_txt,
                        rate_limit_info=rate_limit_event,
                        total_ms=int((time.perf_counter() - t0) * 1000),
                    )
                u = ev.get("usage") or {}
                usage = {
                    "input_tokens": int(u.get("input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0),
                    "cache_read_tokens": int(u.get("cache_read_input_tokens") or 0),
                    "output_tokens": int(u.get("output_tokens") or 0),
                }
                session_id = str(ev.get("session_id") or "")
                final_text = str(ev.get("result") or "").strip() or "".join(chunks).strip()
                if first_ms is None and final_text:
                    first_ms = max(1, int((time.perf_counter() - t0) * 1000))
                return ChatTurnResult(
                    ok=bool(final_text),
                    text=final_text,
                    model=reported or self.model,
                    strength=self.effort,
                    usage=usage,
                    session_id=session_id,
                    first_word_ms=first_ms,
                    total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
                    rate_limit_info=rate_limit_event,
                    error="" if final_text else "claude returned an empty response",
                )

    def cancel_active(self) -> None:
        self.close()

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        reap_process_tree(proc)
        self._temp.cleanup()


class CodexChatWorker:
    """
    Kept-open `codex app-server --forced-login-method chatgpt --stdio` read-only chat worker.
    Streams `item/agentMessage/delta` and supports clean `turn/interrupt` on Stop.
    """

    def __init__(self, model: str, system_prompt: str, job: WindowsJobObject | None = None, *, effort: str = "") -> None:
        self.agent = "gpt"
        self.model = model or "gpt-default"
        self.effort = (effort or "low").strip().lower()
        self._reported_model = ""
        self.system_prompt = system_prompt
        self._job = job
        self._proc: subprocess.Popen[str] | None = None
        self._temp = tempfile.TemporaryDirectory(prefix="splitdeck-chat-codex-", ignore_cleanup_errors=True)
        self._ro_dir = self._temp.name
        self._line_q: queue.Queue[str | None] = queue.Queue()
        self._thread_id: str | None = None
        self._active_turn_id: str | None = None
        self._req_id = 0

    def is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None and bool(self._thread_id)

    def _send(self, obj: dict[str, Any]) -> None:
        assert self._proc is not None and self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(obj) + "\n")
        self._proc.stdin.flush()

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def start(self) -> None:
        if self.is_alive():
            return
        exe = shutil.which("codex")
        if not exe:
            raise RuntimeError("GPT not connected — Codex CLI not found on PATH.")
        self._line_q = queue.Queue()
        self._thread_id = None
        self._active_turn_id = None
        self._req_id = 0

        cmd = [exe, "app-server", "--forced-login-method", "chatgpt", "--stdio"]
        self._proc = subprocess.Popen(cmd, **_popen_kwargs(self._ro_dir))
        self._errors = _drain_errors(self._proc)
        if self._job:
            self._job.assign_process(self._proc)

        proc_ref = self._proc
        q_ref = self._line_q

        def _pump() -> None:
            try:
                if proc_ref.stdout:
                    for line in proc_ref.stdout:
                        q_ref.put(line)
            finally:
                q_ref.put(None)

        threading.Thread(target=_pump, daemon=True).start()

        # Handshake: initialize -> initialized -> thread/start (zero tokens!)
        init_id = self._next_id()
        self._send(
            {
                "jsonrpc": "2.0",
                "id": init_id,
                "method": "initialize",
                "params": {"clientInfo": {"name": "splitdeck", "version": "0.3.0"}, "capabilities": {}},
            }
        )
        self._wait_response(init_id, timeout_sec=12.0)
        self._send({"jsonrpc": "2.0", "method": "initialized"})

        ts_id = self._next_id()
        t_params: dict[str, Any] = {
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "cwd": self._ro_dir,
            "ephemeral": True,
            "baseInstructions": self.system_prompt,
        }
        if self.model and self.model not in ("gpt-default", "codex-default"):
            t_params["model"] = self.model
        self._send({"jsonrpc": "2.0", "id": ts_id, "method": "thread/start", "params": t_params})
        resp = self._wait_response(ts_id, timeout_sec=12.0)
        res = (resp or {}).get("result") or {}
        tid = (res.get("thread") or {}).get("id") or res.get("threadId")
        if not tid:
            err = (resp or {}).get("error") or {}
            msg = str(err.get("message") or "codex app-server failed to start thread")
            self.close()
            if is_codex_auth_error(msg):
                raise RuntimeError("GPT not connected — please sign in with ChatGPT (`codex login`).")
            raise RuntimeError(msg)
        self._thread_id = str(tid)
        self._reported_model = str(res.get("model") or (res.get("thread") or {}).get("model") or "").strip()

    def _wait_response(self, target_id: int, timeout_sec: float) -> dict[str, Any] | None:
        deadline = time.perf_counter() + timeout_sec
        while time.perf_counter() < deadline:
            try:
                line = self._line_q.get(timeout=min(0.1, max(0.01, deadline - time.perf_counter())))
            except queue.Empty:
                continue
            if line is None:
                return None
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(msg, dict) and msg.get("id") == target_id:
                return msg
        return None

    def send_turn(
        self,
        prompt: str,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        files: list[dict] | None = None,
        timeout_sec: float = 180.0,
    ) -> ChatTurnResult:
        if not self.is_alive():
            self.start()
        assert self._thread_id is not None

        t0 = time.perf_counter()
        req_id = self._next_id()
        self._active_turn_id = None
        self._send(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "turn/start",
                "params": {
                    "threadId": self._thread_id,
                    "input": [{"type": "text", "text": prompt}, *codex_inputs(files or [])],
                    "effort": self.effort or "low",
                },
            }
        )

        chunks: list[str] = []
        first_ms: int | None = None
        usage = empty_usage()
        deadline = t0 + timeout_sec
        interrupted = False

        while True:
            if cancel_event and cancel_event.is_set() and not interrupted:
                interrupted = True
                if self._active_turn_id and self._thread_id:
                    try:
                        self._send(
                            {
                                "jsonrpc": "2.0",
                                "id": self._next_id(),
                                "method": "turn/interrupt",
                                "params": {"threadId": self._thread_id, "turnId": self._active_turn_id},
                            }
                        )
                    except Exception:
                        pass
                # Wait briefly for interrupt ack, then reset worker so no partial state lingers
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    stopped=True,
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )

            rem = deadline - time.perf_counter()
            if rem <= 0:
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    error=f"codex chat timed out after {int(timeout_sec)}s",
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )

            try:
                line = self._line_q.get(timeout=min(0.1, rem))
            except queue.Empty:
                continue
            if line is None:
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    error="codex app-server exited unexpectedly: " + " | ".join(self._errors),
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict):
                continue

            if msg.get("id") == req_id:
                if msg.get("error"):
                    err_m = str((msg["error"] or {}).get("message") or "codex turn error")
                    if is_codex_auth_error(err_m):
                        err_m = f"GPT not connected — {err_m}"
                    return ChatTurnResult(
                        ok=False,
                        text="",
                        model=self.model,
                        error=err_m,
                        total_ms=int((time.perf_counter() - t0) * 1000),
                    )
                turn_obj = ((msg.get("result") or {}).get("turn")) or {}
                if turn_obj.get("id"):
                    self._active_turn_id = str(turn_obj["id"])
                continue

            m = msg.get("method")
            params = msg.get("params") or {}
            if m == "turn/started":
                turn_obj = params.get("turn") or {}
                if turn_obj.get("id"):
                    self._active_turn_id = str(turn_obj["id"])
            elif m == "item/agentMessage/delta":
                delta = params.get("delta") or ""
                if delta:
                    if first_ms is None:
                        first_ms = max(1, int((time.perf_counter() - t0) * 1000))
                    chunks.append(delta)
                    if on_delta:
                        on_delta(delta)
            elif m == "thread/tokenUsage/updated":
                tu = params.get("tokenUsage") or {}
                last = tu.get("last") or {}
                if last:
                    in_t = int(last.get("inputTokens") or 0)
                    cr_t = int(last.get("cachedInputTokens") or 0)
                    usage = {
                        "input_tokens": max(0, in_t - cr_t),
                        "cache_read_tokens": cr_t,
                        "output_tokens": int(last.get("outputTokens") or 0),
                    }
            elif m == "turn/completed":
                self._active_turn_id = None
                text = "".join(chunks).strip()
                if first_ms is None and text:
                    first_ms = max(1, int((time.perf_counter() - t0) * 1000))
                turn_obj = params.get("turn") or {}
                status = str(turn_obj.get("status") or "").lower()
                reported_m = self._reported_model or ("" if self.model in ("gpt-default", "codex-default") else self.model)
                if status == "failed":
                    err_m = str((turn_obj.get("error") or {}).get("message") or "codex turn failed")
                    return ChatTurnResult(
                        ok=False,
                        text="",
                        model=reported_m,
                        strength=self.effort or "low",
                        usage=usage,
                        error=err_m,
                        total_ms=int((time.perf_counter() - t0) * 1000),
                    )
                return ChatTurnResult(
                    ok=bool(text),
                    text=text,
                    model=reported_m,
                    strength=self.effort or "low",
                    usage=usage,
                    session_id=self._thread_id or "",
                    first_word_ms=first_ms,
                    total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
                    error="" if text else "codex returned an empty response",
                )

    def cancel_active(self) -> None:
        self.close()

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        self._thread_id = None
        self._active_turn_id = None
        reap_process_tree(proc)
        self._temp.cleanup()


class GeminiChatWorker:
    """
    Kept-open `agy --mode plan --disable-slash-commands --input-format stream-json --output-format stream-json`
    read-only chat worker streaming `step_update.text_delta` chunks.
    """

    def __init__(self, model: str, system_prompt: str, job: WindowsJobObject | None = None, *, effort: str = "") -> None:
        self.agent = "gemini"
        self.model = model or "gemini-default"
        self.effort = (effort or "").strip().lower()
        self._reported_model = ""
        self._slug_strength = ""
        for suf in ("-low", "-medium", "-high", "-xhigh", "-max"):
            if self.model.lower().endswith(suf):
                self._slug_strength = suf[1:]
                break
        self.system_prompt = system_prompt
        self._job = job
        self._proc: subprocess.Popen[str] | None = None
        self._temp = tempfile.TemporaryDirectory(prefix="splitdeck-chat-agy-", ignore_cleanup_errors=True)
        self._ro_dir = self._temp.name
        self._line_q: queue.Queue[str | None] = queue.Queue()
        self._conv_id = ""

    def is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def start(self) -> None:
        if self.is_alive():
            return
        exe = shutil.which("agy")
        if not exe:
            raise RuntimeError("agy (Antigravity CLI) not found on PATH")
        cmd = [
            exe,
            "--mode",
            "plan",
            "--disable-slash-commands",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
        ]
        if self.model and self.model != "gemini-default":
            cmd.extend(["--model", self.model])
        if self.effort and not self._slug_strength:
            cmd.extend(["--effort", self.effort])
        self._line_q = queue.Queue()
        self._conv_id = ""
        self._proc = subprocess.Popen(cmd, **_popen_kwargs(self._ro_dir))
        self._errors = _drain_errors(self._proc)
        if self._job:
            self._job.assign_process(self._proc)

        proc_ref = self._proc
        q_ref = self._line_q

        def _pump() -> None:
            try:
                if proc_ref.stdout:
                    for line in proc_ref.stdout:
                        q_ref.put(line)
            finally:
                q_ref.put(None)

        threading.Thread(target=_pump, daemon=True).start()

    def send_turn(
        self,
        prompt: str,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        files: list[dict] | None = None,
        timeout_sec: float = 180.0,
    ) -> ChatTurnResult:
        if not self.is_alive():
            self.start()
        assert self._proc is not None and self._proc.stdin is not None
        if files:      # agy takes only text here; the page and the server stop this earlier
            return ChatTurnResult(ok=False, text="", model=self.model, error="Gemini cannot read pictures here.")
        payload = {"event": "user", "message": {"role": "user", "content": prompt}}
        t0 = time.perf_counter()
        self._proc.stdin.write(json.dumps(payload) + "\n")
        self._proc.stdin.flush()

        chunks: list[str] = []
        first_ms: int | None = None
        usage = empty_usage()
        deadline = t0 + timeout_sec

        while True:
            if cancel_event and cancel_event.is_set():
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    stopped=True,
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            rem = deadline - time.perf_counter()
            if rem <= 0:
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    error=f"agy chat timed out after {int(timeout_sec)}s",
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            try:
                line = self._line_q.get(timeout=min(0.1, rem))
            except queue.Empty:
                continue
            if line is None:
                self.close()
                return ChatTurnResult(
                    ok=False,
                    text="",
                    model=self.model,
                    error="agy chat process exited unexpectedly: " + " | ".join(self._errors),
                    total_ms=int((time.perf_counter() - t0) * 1000),
                )
            s = line.strip()
            if not s:
                continue
            try:
                ev = json.loads(s)
            except json.JSONDecodeError:
                continue
            if not isinstance(ev, dict):
                continue

            et = ev.get("event")
            if et == "init":
                if ev.get("conversation_id"):
                    self._conv_id = str(ev["conversation_id"])
                if ev.get("model"):
                    self._reported_model = str(ev["model"])
            elif et == "step_update":
                su = ev.get("step_update") or {}
                if su.get("model"):
                    self._reported_model = str(su["model"])
                if su.get("step_type") == "agent_response":
                    delta = su.get("text_delta")
                    if isinstance(delta, str) and delta:
                        if first_ms is None:
                            first_ms = max(1, int((time.perf_counter() - t0) * 1000))
                        chunks.append(delta)
                        if on_delta:
                            on_delta(delta)
                    if su.get("state") == "DONE" and isinstance(su.get("usage"), dict):
                        u = su["usage"]
                        usage = {
                            "input_tokens": int(u.get("input_tokens") or 0),
                            "cache_read_tokens": int(u.get("cache_read_tokens") or 0),
                            "output_tokens": int(u.get("output_tokens") or 0),
                        }
            elif et == "result":
                res = ev.get("result") or {}
                if res.get("conversation_id"):
                    self._conv_id = str(res["conversation_id"])
                if res.get("model"):
                    self._reported_model = str(res["model"])
                reported_m = self._reported_model or ("" if self.model == "gemini-default" else self.model)
                reported_s = self._slug_strength or self.effort
                status = str(res.get("status") or "").upper()
                if status and status != "SUCCESS":
                    err_m = str(res.get("error") or res.get("response") or f"agy status {status}")
                    return ChatTurnResult(
                        ok=False,
                        text="",
                        model=reported_m,
                        strength=reported_s,
                        error=err_m,
                        total_ms=int((time.perf_counter() - t0) * 1000),
                    )
                text = str(res.get("response") or "").strip() or "".join(chunks).strip()
                if first_ms is None and text:
                    first_ms = max(1, int((time.perf_counter() - t0) * 1000))
                return ChatTurnResult(
                    ok=bool(text),
                    text=text,
                    model=reported_m,
                    strength=reported_s,
                    usage=usage,
                    session_id=self._conv_id,
                    first_word_ms=first_ms,
                    total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
                    error="" if text else "agy returned an empty response",
                )

    def cancel_active(self) -> None:
        self.close()

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        self._conv_id = ""
        reap_process_tree(proc)
        self._temp.cleanup()


@dataclass
class _PoolEntry:
    worker: PersistentChatWorker
    model: str
    last_used: float
    effort: str = ""
    has_completed_turn: bool = False


class ChatSessionPool:
    """
    Manages one kept-open read-only chat worker per (project_id, agent).
    - Isolates projects completely (one process/thread per project & AI).
    - Tracks whether a worker has completed a turn + matches model -> triggers DB recap whenever fresh/restarted/changed.
    - Enforces check_adapter_guards on every call.
    - Reaps workers idle for >= 10 minutes.
    - Uses Windows Job Object (KILL_ON_JOB_CLOSE) so zero orphan children survive server death.
    """

    def __init__(
        self,
        *,
        gpt_mode: str = "fake",
        worker_factory: Callable[[str, str, str], PersistentChatWorker] | None = None,
        idle_timeout_sec: float = DEFAULT_IDLE_TIMEOUT_SEC,
        enable_reaper_thread: bool = True,
    ) -> None:
        self.gpt_mode = gpt_mode
        self.idle_timeout_sec = float(idle_timeout_sec)
        self._job = WindowsJobObject()
        self._worker_factory = worker_factory or self._default_factory
        self._entries: dict[tuple[int, str], _PoolEntry] = {}
        self._pool_lock = threading.Lock()
        self._locks: dict[tuple[int, str], threading.Lock] = {}
        self._closed = False
        self._stop_reaper = threading.Event()
        if enable_reaper_thread and self.idle_timeout_sec > 0:
            interval = max(0.2, min(30.0, self.idle_timeout_sec / 2.0))
            t = threading.Thread(target=self._reaper_loop, args=(interval,), daemon=True)
            t.start()

    def _default_factory(self, agent: str, model: str, system_prompt: str, effort: str = "") -> PersistentChatWorker:
        if agent == "claude":
            return ClaudeChatWorker(model=model, system_prompt=system_prompt, job=self._job, effort=effort)
        if agent == "gpt":
            if self.gpt_mode != "codex":
                raise RuntimeError("FakeGPT uses one-shot adapter")
            return CodexChatWorker(model=model, system_prompt=system_prompt, job=self._job, effort=effort)
        if agent == "gemini":
            return GeminiChatWorker(model=model, system_prompt=system_prompt, job=self._job, effort=effort)
        raise RuntimeError(f"Unknown chat agent: {agent}")

    def _reaper_loop(self, interval: float) -> None:
        while not self._stop_reaper.wait(timeout=interval):
            self.reap_idle()

    def reap_idle(self, *, now: float | None = None) -> int:
        cur = time.monotonic() if now is None else now
        to_close: list[PersistentChatWorker] = []
        with self._pool_lock:
            for key, entry in list(self._entries.items()):
                if not self._locks[key].locked() and (cur - entry.last_used) >= self.idle_timeout_sec:
                    to_close.append(entry.worker)
                    self._entries.pop(key, None)
        for w in to_close:
            try:
                w.close()
            except Exception:
                pass
        return len(to_close)

    def _lock_for(self, project_id: int, agent: str) -> threading.Lock:
        with self._pool_lock:
            return self._locks.setdefault((project_id, agent), threading.Lock())

    def _start(self, agent: str, model: str, effort: str = "") -> PersistentChatWorker:
        try:
            sig = inspect.signature(self._worker_factory)
            params = list(sig.parameters.values())
            accepts_effort = (
                "effort" in sig.parameters
                or len(params) >= 4
                or any(p.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD) for p in params)
            )
        except (TypeError, ValueError):
            accepts_effort = False
        if accepts_effort:
            worker = self._worker_factory(agent, model, QUICK_CHAT_SYSTEM_PROMPT, effort)
        else:
            worker = self._worker_factory(agent, model, QUICK_CHAT_SYSTEM_PROMPT)
        try:
            worker.start()
            return worker
        except Exception:
            worker.close()
            raise

    def warm(self, project_id: int, agent: str, model: str, effort: str = "") -> bool:
        lock = self._lock_for(project_id, agent)
        if not lock.acquire(blocking=False):
            return False  # Never interrupt a turn or another warm-up.
        try:
            return self._warm(project_id, agent, model, effort=effort)
        finally:
            lock.release()

    def summarise(self, agent: str, model: str, prompt: str, cancel_event: threading.Event, effort: str = "") -> ChatTurnResult:
        """One isolated lightweight conversation, never the project's chat worker."""
        if self._closed or cancel_event.is_set():
            return ChatTurnResult(ok=False, text="", model=model, stopped=True)
        worker = self._start(agent, model, effort=effort)
        try:
            return worker.send_turn(prompt, cancel_event=cancel_event)
        finally:
            worker.close()

    def _warm(self, project_id: int, agent: str, model: str, effort: str = "") -> bool:
        """
        Pre-starts ONLY the single chosen AI worker for a project WITHOUT sending any message or using any tokens.
        """
        if self._closed:
            return False
        if agent == "gpt" and self.gpt_mode != "codex" and self._worker_factory == self._default_factory:
            return False
        key = (project_id, agent)
        with self._pool_lock:
            existing = self._entries.get(key)
            if existing and existing.model == model and existing.effort == effort and existing.worker.is_alive():
                existing.last_used = time.monotonic()
                return True
        try:
            worker = self._start(agent, model, effort=effort)
        except Exception:
            return False
        old_worker: PersistentChatWorker | None = None
        with self._pool_lock:
            if self._closed:
                old_worker = worker
            else:
                prev = self._entries.get(key)
                if prev and prev.worker is not worker:
                    old_worker = prev.worker
                self._entries[key] = _PoolEntry(
                    worker=worker,
                    model=model,
                    effort=effort,
                    last_used=time.monotonic(),
                    has_completed_turn=False,
                )
        if old_worker:
            try:
                old_worker.close()
            except Exception:
                pass
        return True

    def send_chat(
        self,
        project_id: int,
        agent: str,
        model: str,
        prompt_builder: Callable[[bool], str],
        *,
        effort: str = "",
        work_dir: str,
        extra_dirs: list[str] | None = None,
        project_folder: str | None = None,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        fallback_fn: Callable[[str], AdapterResult] | None = None,
        files: list[dict] | None = None,
    ) -> ChatTurnResult:
        with self._lock_for(project_id, agent):
            if self._closed or (cancel_event and cancel_event.is_set()):
                return ChatTurnResult(ok=False, text="", model=model, strength=effort, stopped=True)
            return self._send_locked(project_id, agent, model, prompt_builder,
                effort=effort,
                work_dir=work_dir, extra_dirs=extra_dirs, project_folder=project_folder,
                on_delta=on_delta, cancel_event=cancel_event, fallback_fn=fallback_fn, files=files)

    def _send_locked(
        self,
        project_id: int,
        agent: str,
        model: str,
        prompt_builder: Callable[[bool], str],
        *,
        effort: str = "",
        work_dir: str,
        extra_dirs: list[str] | None = None,
        project_folder: str | None = None,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        fallback_fn: Callable[[str], AdapterResult] | None = None,
        files: list[dict] | None = None,
    ) -> ChatTurnResult:
        # 1. Pre-check folder guards BEFORE spawning anything
        pre_err = check_adapter_guards(
            prompt="",
            work_dir=work_dir,
            extra_dirs=extra_dirs,
            project_folder=project_folder,
        )
        if pre_err:
            return ChatTurnResult(ok=False, text="", model=model, strength=effort, error=pre_err)

        key = (project_id, agent)
        entry: _PoolEntry | None = None
        old_worker: PersistentChatWorker | None = None

        with self._pool_lock:
            cur = self._entries.get(key)
            if cur and cur.model == model and cur.effort == effort and cur.worker.is_alive():
                entry = cur
            else:
                if cur:
                    old_worker = cur.worker
                    self._entries.pop(key, None)

        if old_worker:
            try:
                old_worker.close()
            except Exception:
                pass

        # A fresh worker (never completed a turn yet, or restarted after death/Stop/model/strength change) ALWAYS needs DB recap!
        needs_recap = entry is None or not entry.has_completed_turn
        prompt = prompt_builder(needs_recap)

        # 2. Enforce full guards (including secret material check on the built prompt!) BEFORE sending!
        guard_err = check_adapter_guards(
            prompt=prompt,
            work_dir=work_dir,
            extra_dirs=extra_dirs,
            project_folder=project_folder,
        )
        if guard_err:
            return ChatTurnResult(ok=False, text="", model=model, strength=effort, error=guard_err)

        # 3. Ensure live worker (or fall back cleanly to one-shot if keeping open fails)
        if entry is None:
            try:
                worker = self._start(agent, model, effort=effort)
                entry = _PoolEntry(worker=worker, model=model, effort=effort, last_used=time.monotonic(), has_completed_turn=False)
                with self._pool_lock:
                    if self._closed:
                        worker.close()
                        return ChatTurnResult(ok=False, text="", model=model, strength=effort, stopped=True)
                    self._entries[key] = entry
            except Exception as exc:
                return self._run_fallback(prompt_builder, model, str(exc), fallback_fn, cancel_event, effort=effort)

        entry.last_used = time.monotonic()
        try:
            res = entry.worker.send_turn(prompt, on_delta=on_delta, cancel_event=cancel_event, **({"files": files} if files else {}))
            res.used_recap = needs_recap
            if not res.strength and effort:
                res.strength = effort
            if res.stopped:
                self.reset(project_id, agent)
                return res
            if res.ok:
                entry.has_completed_turn = True
                entry.last_used = time.monotonic()
                return res
            # Persistent turn returned non-ok (process died/errored): reset & fallback if provided
            err_msg = res.error or f"{agent} persistent worker failed"
            self.reset(project_id, agent)
            if fallback_fn is not None:
                return self._run_fallback(prompt_builder, model, err_msg, fallback_fn, cancel_event, effort=effort)
            return res
        except Exception as exc:
            self.reset(project_id, agent)
            return self._run_fallback(prompt_builder, model, str(exc), fallback_fn, cancel_event, effort=effort)
        finally:
            entry.last_used = time.monotonic()

    def _run_fallback(
        self,
        prompt_builder: Callable[[bool], str],
        model: str,
        reason: str,
        fallback_fn: Callable[[str], AdapterResult] | None,
        cancel_event: threading.Event | None,
        *,
        effort: str = "",
    ) -> ChatTurnResult:
        if cancel_event and cancel_event.is_set():
            return ChatTurnResult(ok=False, text="", model=model, strength=effort, stopped=True)
        if fallback_fn is None:
            return ChatTurnResult(ok=False, text="", model=model, strength=effort, error=reason)
        recap_prompt = prompt_builder(True)
        t0 = time.perf_counter()
        fb = fallback_fn(recap_prompt)
        ms = max(1, int((time.perf_counter() - t0) * 1000))
        if cancel_event and cancel_event.is_set():
            return ChatTurnResult(ok=False, text="", model=model, strength=effort, stopped=True, total_ms=ms)
        return ChatTurnResult(
            ok=fb.ok,
            text=fb.text,
            model=fb.model or model,
            strength=getattr(fb, "strength", "") or effort,
            usage=dict(fb.usage or empty_usage()),
            session_id=fb.session_id,
            first_word_ms=ms if fb.ok else None,
            total_ms=fb.duration_ms or ms,
            error=fb.error,
            is_fake=fb.is_fake,
            rate_limit_info=getattr(fb, "rate_limit_info", None),
            used_recap=True,
        )

    def reset_if_idle(self, project_id: int, agent: str) -> bool:
        """Restarts ONLY this AI's idle worker immediately without touching an answer already running."""
        lock = self._lock_for(project_id, agent)
        if not lock.acquire(blocking=False):
            return False
        try:
            self.reset(project_id, agent)
            return True
        finally:
            lock.release()

    def reset(self, project_id: int, agent: str | None = None) -> None:
        to_close: list[PersistentChatWorker] = []
        with self._pool_lock:
            for key in list(self._entries.keys()):
                pid, ag = key
                if pid == project_id and (agent is None or ag == agent):
                    to_close.append(self._entries.pop(key).worker)
        for w in to_close:
            try:
                w.close()
            except Exception:
                pass

    def close_all(self) -> None:
        self._closed = True
        self._stop_reaper.set()
        to_close: list[PersistentChatWorker] = []
        with self._pool_lock:
            for entry in self._entries.values():
                to_close.append(entry.worker)
            self._entries.clear()
        for w in to_close:
            try:
                w.close()
            except Exception:
                pass
        self._job.close()
