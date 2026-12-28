from __future__ import annotations

import threading
from contextvars import ContextVar
from app.win_job import TurnTree, reap_process_tree
import inspect
import json
import re
import os
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from app.protocol import contains_secret_material, is_secret_path, is_within_allowed_folders

def extract_claude_reported_model(events: list[dict[str, Any]], fallback: str = "") -> str:
    """An assistant's own model outranks aggregate helper usage."""
    result_model = system_model = ""
    for event in reversed(events):
        if not isinstance(event, dict):
            continue
        kind = event.get("type")
        message = event.get("message")
        if kind == "assistant" and isinstance(message, dict) and message.get("model"):
            return str(message["model"])
        if kind in ("result", None) and not result_model:
            usage = event.get("modelUsage")
            result_model = str(event.get("model") or "")
            if not result_model and isinstance(usage, dict) and len(usage) == 1:
                result_model = str(next(iter(usage)))
        if kind == "system" and not system_model:
            system_model = str(event.get("model") or "")
    return result_model or system_model or fallback


work_cancel: ContextVar[threading.Event | None] = ContextVar("work_cancel", default=None)


def _run_cli(cmd, *, input, timeout, capture_output, **kwargs):
    event = work_cancel.get()
    if event is None:
        return subprocess.run(cmd, input=input, timeout=timeout, capture_output=capture_output, **kwargs)
    if event.is_set():
        raise InterruptedError("Stopped")
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000004  # CREATE_SUSPENDED
    with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, **kwargs) as proc:
        tree = TurnTree() if os.name == "nt" else None
        finished = threading.Event()

        def stop():
            if tree:
                tree.stop()
            else:
                reap_process_tree(proc)

        def watch():
            while not finished.wait(.025):
                if event.is_set():
                    stop()
                    return

        try:
            if tree:
                tree.join_and_resume(proc)
            if event.is_set():
                stop()
                raise InterruptedError("Stopped")
            watcher = threading.Thread(target=watch, daemon=True)
            watcher.start()
            try:
                out, err = proc.communicate(input=input, timeout=timeout)
                return subprocess.CompletedProcess(cmd, proc.returncode, out, err)
            finally:
                finished.set()
                watcher.join()
        except subprocess.TimeoutExpired:
            stop()
            raise
        finally:
            if tree:
                tree.finish()


BLOCKED_ENV_KEYS = {
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "ELEVENLABS_API_KEY",
}

CODEX_AUTH_ERROR_MARKERS = (
    "not logged in",
    "please log in",
    "run `codex login`",
    "codex login",
    "unauthorized",
    "401",
    "authentication",
    "not authenticated",
    "sign in with chatgpt",
    "login required",
)


def empty_usage() -> dict[str, int]:
    return {"input_tokens": 0, "cache_read_tokens": 0, "output_tokens": 0}


@dataclass
class AdapterResult:
    ok: bool
    text: str
    usage: dict[str, int] = field(default_factory=empty_usage)
    model: str = ""
    strength: str = ""
    session_id: str = ""
    duration_ms: int = 0
    error: str = ""
    is_fake: bool = False
    rate_limit_info: dict[str, Any] | None = None
    complete: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "text": self.text,
            "usage": dict(self.usage),
            "model": self.model,
            "strength": self.strength,
            "session_id": self.session_id,
            "duration_ms": self.duration_ms,
            "error": self.error,
            "is_fake": self.is_fake,
            "complete": self.complete,
            "rate_limit_info": self.rate_limit_info,
        }


class ModelAdapter(Protocol):
    name: str
    is_fake: bool

    def send(
        self,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
    ) -> AdapterResult: ...


def sanitized_subprocess_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    """Strips API-key env vars so CLIs always use the user's subscription login and never burn API keys."""
    source = dict(os.environ if base_env is None else base_env)
    return {k: v for k, v in source.items() if k.upper() not in BLOCKED_ENV_KEYS}


def get_gpt_mode(override: str | None = None) -> str:
    mode = (override if override is not None else os.environ.get("GPT_MODE", "fake")).strip().lower()
    if mode not in ("fake", "codex"):
        return "fake"
    return mode


def check_adapter_guards(
    *,
    prompt: str,
    work_dir: str,
    extra_dirs: list[str] | None = None,
    project_folder: str | None = None,
) -> str | None:
    """
    Shared guard enforced before EVERY adapter call (Claude, Gemini, Codex, FakeGPT).
    Returns an error message if blocked, or None if allowed.
    """
    if work_dir and is_secret_path(work_dir):
        return "Guard blocked: refusing to target a secrets/.env path."
    for d in extra_dirs or []:
        if d and is_secret_path(d):
            return f"Guard blocked: refusing secrets/.env extra folder ({d})."
    if project_folder and work_dir:
        if not is_within_allowed_folders(work_dir, project_folder, extra_dirs or []):
            return "Guard blocked: working folder is outside the approved project folder boundary."
    if contains_secret_material(prompt):
        return "Guard blocked: prompt appears to contain an API key, private key, or .env secret."
    return None


class GuardedAdapter:
    """Wraps any ModelAdapter so folder-boundary and secrets guards always run first."""

    def __init__(self, inner: ModelAdapter) -> None:
        self.inner = inner

    @property
    def name(self) -> str:
        return self.inner.name

    @property
    def is_fake(self) -> bool:
        return bool(getattr(self.inner, "is_fake", False))

    def send(
        self,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
        project_folder: str | None = None,
        effort: str = "",
    ) -> AdapterResult:
        guard_err = check_adapter_guards(
            prompt=prompt,
            work_dir=work_dir,
            extra_dirs=extra_dirs,
            project_folder=project_folder,
        )
        if guard_err:
            return AdapterResult(
                ok=False,
                text="",
                usage=empty_usage(),
                model=model or self.name,
                strength=effort,
                session_id=session_id,
                error=guard_err,
                is_fake=self.is_fake,
            )
        kwargs: dict[str, Any] = {
            "prompt": prompt,
            "role": role,
            "mode": mode,
            "model": model,
            "work_dir": work_dir,
            "session_id": session_id,
            "extra_dirs": extra_dirs,
            "timeout_sec": timeout_sec,
        }
        if role in ("web", "web_context"):
            if self.is_fake and role == "web":
                return AdapterResult(ok=False, text="", model=model, error="GPT can't search here")
            kwargs.update(mode="read-only", work_dir="", session_id="", extra_dirs=[], timeout_sec=min(90, timeout_sec))
        target_fn = getattr(self.inner.send, "_mock_wraps", None) or self.inner.send
        try:
            sig = inspect.signature(target_fn)
            if "effort" in sig.parameters or (
                effort and any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
            ):
                kwargs["effort"] = effort
        except (TypeError, ValueError):
            pass
        return self.inner.send(**kwargs)


class ClaudeAdapter:
    """Drives the user's locally signed-in `claude` CLI (zero API keys)."""

    name = "claude"
    is_fake = False

    def send(
        self,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
        effort: str = "",
    ) -> AdapterResult:
        exe = shutil.which("claude")
        if not exe:
            return AdapterResult(ok=False, text="", model=model, strength=effort, error="claude CLI not found on PATH")

        allow_edits = mode == "write"
        perm = "dontAsk" if role in ("web", "web_context") else "acceptEdits" if allow_edits else "plan"
        cmd = [
            exe,
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--settings", '{"outputStyle":"default"}',
            "--permission-mode",
            perm,
            "--disable-slash-commands",
        ]
        if model:
            cmd.extend(["--model", model])
        if effort:
            cmd.extend(["--effort", effort])
        if role in ("web", "web_context"):
            tools = "WebSearch,WebFetch" if role == "web" else ""
            cmd.extend(["--safe-mode", "--strict-mcp-config", "--no-session-persistence",
                        "--tools", tools, "--allowedTools", tools])
        if session_id:
            cmd.extend(["--resume", session_id])
        for d in extra_dirs or []:
            if d and Path(d).exists():
                cmd.extend(["--add-dir", d])

        cwd = work_dir if (allow_edits and work_dir and Path(work_dir).is_dir()) else tempfile.mkdtemp(prefix="splitdeck-ro-")
        started = time.perf_counter()
        try:
            proc = _run_cli(
                cmd,
                input=prompt,
                text=True,
                encoding="utf-8",
                errors="replace",
                capture_output=True,
                cwd=cwd,
                env=sanitized_subprocess_env(),
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return AdapterResult(
                ok=False,
                text="",
                model=model,
                strength=effort,
                duration_ms=int((time.perf_counter() - started) * 1000),
                error=f"claude timed out after {timeout_sec}s",
            )
        ms = int((time.perf_counter() - started) * 1000)
        if proc.returncode != 0:
            return AdapterResult(
                ok=False,
                text=proc.stdout.strip(),
                model=model,
                strength=effort,
                duration_ms=ms,
                error=f"claude exit {proc.returncode}: {cli_failure(proc.stdout, proc.stderr)}",
            )

        raw = proc.stdout.strip()
        return self._parse_claude_output(raw, model=model, session_id=session_id, duration_ms=ms, effort=effort)

    @staticmethod
    def _parse_claude_output(
        raw: str,
        *,
        model: str,
        session_id: str,
        duration_ms: int,
        effort: str = "",
    ) -> AdapterResult:
        # 1. Try stream-json (JSONL) first; capture passive rate_limit_event and real reported model if present.
        result_event: dict[str, Any] | None = None
        rate_limit_event: dict[str, Any] | None = None
        assistant_texts: list[str] = []
        model_events = []
        parsed_any = False

        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(ev, dict):
                continue
            parsed_any = True
            ev_type = ev.get("type")
            if ev_type in ("system", "assistant", "result", None):
                model_events.append(ev)
            if ev_type == "rate_limit_event":
                # Keep only quota fields (no uuid/session_id/tokens)
                rate_limit_event = {
                    "written_at": ev.get("written_at"),
                    "rate_limit_info": ev.get("rate_limit_info") if isinstance(ev.get("rate_limit_info"), dict) else {},
                }
            elif ev_type == "result" or ("result" in ev and ev_type is None):
                result_event = ev
            elif ev_type == "assistant":
                msg = ev.get("message") or {}
                for blk in (msg.get("content") or []):
                    if isinstance(blk, dict) and blk.get("type") == "text" and blk.get("text"):
                        assistant_texts.append(str(blk["text"]).strip())

        effective_model = extract_claude_reported_model(model_events, model)
        if result_event is not None:
            if result_event.get("is_error"):
                return AdapterResult(ok=False, text="", model=effective_model, duration_ms=duration_ms,
                                     error=cli_failure(raw, ""), rate_limit_info=rate_limit_event)
            usage = result_event.get("usage") or {}
            final = result_event.get("result")
            text = str(final or "").strip() or "\n".join(assistant_texts).strip()
            # Chat may use the fallback. A review needs the final event's own text.
            complete = (result_event.get("type") == "result" and isinstance(final, str)
                        and bool(final.strip()) and not result_event.get("error")
                        and result_event.get("subtype", "success") == "success")
            return AdapterResult(
                ok=True, complete=complete,
                text=text,
                usage={
                    "input_tokens": int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0),
                    "cache_read_tokens": int(usage.get("cache_read_input_tokens") or 0),
                    "output_tokens": int(usage.get("output_tokens") or 0),
                },
                model=effective_model,
                strength=effort,
                session_id=str(result_event.get("session_id") or session_id),
                duration_ms=duration_ms,
                rate_limit_info=rate_limit_event,
            )

        # 2. Fallback: single JSON object (legacy `--output-format json`)
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                usage = data.get("usage") or {}
                fb_model = extract_claude_reported_model([data], effective_model)
                return AdapterResult(
                    ok=True,
                    text=str(data.get("result") or "").strip(),
                    usage={
                        "input_tokens": int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0),
                        "cache_read_tokens": int(usage.get("cache_read_input_tokens") or 0),
                        "output_tokens": int(usage.get("output_tokens") or 0),
                    },
                    model=fb_model,
                    strength=effort,
                    session_id=str(data.get("session_id") or session_id),
                    duration_ms=duration_ms,
                    rate_limit_info=rate_limit_event,
                )
        except json.JSONDecodeError:
            pass

        if parsed_any and assistant_texts:
            return AdapterResult(
                ok=True,
                text="\n".join(assistant_texts).strip(),
                model=effective_model,
                strength=effort,
                session_id=session_id,
                duration_ms=duration_ms,
                rate_limit_info=rate_limit_event,
            )
        return AdapterResult(
            ok=bool(raw),
            text=raw,
            model=effective_model,
            strength=effort,
            session_id=session_id,
            duration_ms=duration_ms,
            rate_limit_info=rate_limit_event,
        )


class GeminiAdapter:
    """Drives the user's locally signed-in `agy` (Antigravity) CLI (zero API keys)."""

    name = "gemini"
    is_fake = False

    def send(
        self,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
        effort: str = "",
    ) -> AdapterResult:
        exe = shutil.which("agy")
        if not exe:
            return AdapterResult(ok=False, text="", model=model, strength=effort, error="agy (Antigravity CLI) not found on PATH")

        # Important: agy ignores stdin when -p is passed, so we NEVER pass -p here.
        allow_edits = mode == "write"
        agy_mode = "accept-edits" if allow_edits else "plan"
        cmd = [exe, "--mode", agy_mode, "--disable-slash-commands", "--output-format", "text"]
        if role in ("web", "web_context"):
            # Session only. Plan mode alone still allows workspace reads.
            permissions = {"allow": ["read_url(*)"], "deny": [
                "read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)", "mcp(*)", "execute_url(*)",
            ]}
            if role == "web_context":
                permissions["allow"] = []
                permissions["deny"].append("read_url(*)")
            cmd.extend(["--no-server", "--settings", json.dumps({"permissions": permissions})])
        slug_strength = ""
        if model and model != "gemini-default":
            cmd.extend(["--model", model])
            for suf in ("-low", "-medium", "-high", "-xhigh", "-max"):
                if model.lower().endswith(suf):
                    slug_strength = suf[1:]
                    break
        if effort and not slug_strength:
            cmd.extend(["--effort", effort])
        if session_id:
            cmd.extend(["--conversation", session_id])
        for d in extra_dirs or []:
            if d and Path(d).exists():
                cmd.extend(["--add-dir", d])

        reported_model = model if (model and model != "gemini-default") else ""
        reported_strength = slug_strength or effort

        cwd = work_dir if (allow_edits and work_dir and Path(work_dir).is_dir()) else tempfile.mkdtemp(prefix="splitdeck-agy-ro-")
        started = time.perf_counter()
        try:
            proc = _run_cli(
                cmd,
                input=prompt,
                text=True,
                encoding="utf-8",
                errors="replace",
                capture_output=True,
                cwd=cwd,
                env=sanitized_subprocess_env(),
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return AdapterResult(
                ok=False,
                text="",
                model=reported_model,
                strength=reported_strength,
                duration_ms=int((time.perf_counter() - started) * 1000),
                error=f"agy timed out after {timeout_sec}s",
            )
        ms = int((time.perf_counter() - started) * 1000)
        out = proc.stdout.strip()
        if proc.returncode != 0 or not out:
            err = f"agy exit {proc.returncode}: {cli_failure(out, proc.stderr)}"
            # agy's own text suggests switching all permission checks off. Never show that as a tip.
            if "auto-denied" in err or "--dangerously-skip-permissions" in err:
                tool = re.search(r'required the "(\w+)" permission', err)
                wanted = "run a command" if tool and tool[1] == "command" else "use a tool"
                err = f"Gemini wanted to {wanted} that is not allowed here, so it was blocked. Try again, or let Claude or GPT do this step."
            return AdapterResult(ok=False, text=out, model=reported_model, strength=reported_strength, duration_ms=ms, error=err)
        # Gemini has no end event. Exit 0 and nonempty stdout are all we get.
        # The merge gate additionally requires the exact verdict line.
        return AdapterResult(ok=True, complete=True, text=out, model=reported_model, strength=reported_strength, session_id=session_id, duration_ms=ms)


def parse_codex_jsonl(raw_stdout: str, fallback_session_id: str = "") -> tuple[str, str, dict[str, int], bool]:
    """Return chat text, thread ID, usage and whether the turn finished."""
    thread_id = fallback_session_id
    messages: list[str] = []
    usage = empty_usage()
    complete = False
    failed = False
    turn_start = 0

    for line in (raw_stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        complete = False
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(ev, dict):
            continue
        ev_type = ev.get("type")
        if ev_type in ("turn.started", "thread.started"):
            turn_start = len(messages)
        if ev_type in ("turn.failed", "response.failed", "error") or ev.get("error"):
            failed = True
        if ev_type == "thread.started" and ev.get("thread_id"):
            thread_id = str(ev["thread_id"])
        elif ev_type == "item.completed":
            item = ev.get("item") or {}
            if item.get("type") == "agent_message":
                txt = item.get("text")
                if isinstance(txt, str) and txt.strip():
                    messages.append(txt.strip())
                elif isinstance(item.get("content"), list):
                    parts = [c.get("text", "") for c in item["content"] if isinstance(c, dict) and c.get("text")]
                    if parts:
                        messages.append("\n".join(parts).strip())
        elif ev_type == "turn.completed":
            complete = not failed and len(messages) > turn_start
            turn_start = len(messages)
            u = ev.get("usage") or {}
            usage = {
                "input_tokens": int(u.get("input_tokens") or 0),
                "cache_read_tokens": int(u.get("cached_input_tokens") or u.get("cache_read_input_tokens") or 0),
                "output_tokens": int(u.get("output_tokens") or 0),
            }

    text = "\n\n".join(messages).strip()
    return text, thread_id, usage, complete


def cli_failure(stdout: str, stderr: str) -> str:
    plain = []
    for line in reversed(((stderr or "") + "\n" + (stdout or "")).splitlines()):
        try:
            event = json.loads(line)
        except ValueError:
            if line.strip() and not line.lstrip().lower().startswith("warning"):
                plain.append(line.strip())
            continue
        if not isinstance(event, dict):
            continue
        if event.get("type") in ("result", "error") or event.get("error"):
            reason = event.get("error") or event.get("errors") or event.get("result") or event.get("message")
            if isinstance(reason, dict):
                reason = reason.get("message") or reason
            if reason:
                return str(reason)
    return plain[0] if plain else "No error message returned"


def codex_failure(stdout: str, stderr: str) -> str:
    """Only consider diagnostics, never a successful item or the user's prompt."""
    lines = []
    for line in (stderr + "\n" + stdout).splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get("type") not in ("error", "turn.failed", "response.failed") and not event.get("error"):
                continue
            error = event.get("error") or event
            line = str(error.get("message") or error) if isinstance(error, dict) else str(error)
        if line and not line.upper().startswith("WARNING"):
            lines.append(line)
    for pattern in (r"usage.limit|rate.limit|quota|out of credits|429", r"login|sign in|logged in|authentication|401", r"network|connect|timeout|dns"):
        for line in reversed(lines):
            if re.search(pattern, line, re.I):
                return line[:2000]
    return lines[-1][:2000] if lines else "No error message returned"


def is_codex_auth_error(text: str) -> bool:
    low = (text or "").lower()
    return any(marker in low for marker in CODEX_AUTH_ERROR_MARKERS)


class CodexAdapter:
    """
    Drives the user's locally installed OpenAI Codex CLI (`codex exec`) using ChatGPT login.
    - Never passes OPENAI_API_KEY or CODEX_API_KEY (stripped from subprocess env).
    - Reviewers / read-only turns always run with `--sandbox read-only`.
    - Returns clear 'GPT not connected' error if Codex CLI is missing or not logged in.
    """

    name = "gpt"
    is_fake = False

    def build_command(
        self,
        exe: str,
        *,
        mode: str,
        model: str,
        cwd: str,
        session_id: str,
        extra_dirs: list[str] | None,
        effort: str = "",
    ) -> list[str]:
        sandbox = "workspace-write" if mode == "write" else "read-only"
        cmd = [
            exe,
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--sandbox",
            sandbox,
            "--cd",
            cwd,
        ]
        if model and model not in ("gpt-default", "codex-default"):
            cmd.extend(["--model", model])
        if effort:
            cmd.extend(["--effort", effort])
        for d in extra_dirs or []:
            if d and Path(d).exists():
                cmd.extend(["--add-dir", d])
        if session_id:
            cmd.extend(["resume", session_id, "-"])
        else:
            cmd.append("-")
        return cmd

    def send(
        self,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "gpt-default",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
        effort: str = "",
    ) -> AdapterResult:
        exe = shutil.which("codex")
        if not exe:
            return AdapterResult(
                ok=False,
                text="",
                model=model or "gpt-default",
                strength=effort,
                error="GPT not connected — Codex CLI not found on PATH. Install Codex and sign in with ChatGPT (`codex login`).",
            )

        project_tools = role == "chat_tools" and mode == "read-only"
        if project_tools and (not work_dir or not Path(work_dir).is_dir()):
            return AdapterResult(ok=False, text="", model=model, strength=effort,
                                 error="GPT could not read the project folder.")
        allow_edits = mode == "write"
        cwd = (
            work_dir
            if project_tools or (allow_edits and work_dir and Path(work_dir).is_dir())
            else tempfile.mkdtemp(prefix="splitdeck-codex-ro-")
        )
        cmd = self.build_command(
            exe,
            mode=mode,
            model=model,
            cwd=cwd,
            session_id=session_id,
            extra_dirs=extra_dirs,
            effort=effort,
        )

        if role in ("web", "web_context"):
            disabled = ("shell_tool", "unified_exec", "plugins", "apps", "hooks", "multi_agent",
                        "browser_use", "computer_use", "image_generation", "view_image")
            cmd[2:2] = ["--ignore-user-config", "--ignore-rules", "--ephemeral",
                        "-c", "project_doc_max_bytes=0", "-c", "web_search=live" if role == "web" else "web_search=disabled",
                        *[arg for feature in disabled for arg in ("--disable", feature)]]
        if project_tools:
            # Explicit file data is already guarded and in the prompt.
            # Do not let a file cause additional shell reads.
            cmd[2:2] = ["-c", "project_doc_max_bytes=0", "--disable", "shell_tool", "--disable", "unified_exec"]

        started = time.perf_counter()
        try:
            proc = _run_cli(
                cmd,
                input=prompt,
                text=True,
                encoding="utf-8",
                errors="replace",
                capture_output=True,
                cwd=cwd,
                env=sanitized_subprocess_env(),
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return AdapterResult(
                ok=False,
                text="",
                model=model or "gpt-default",
                duration_ms=int((time.perf_counter() - started) * 1000),
                error=f"codex timed out after {timeout_sec}s",
            )

        ms = int((time.perf_counter() - started) * 1000)
        if proc.returncode != 0:
            combined_err = codex_failure(proc.stdout or "", proc.stderr or "")
            if is_codex_auth_error(combined_err):
                return AdapterResult(
                    ok=False,
                    text="",
                    model=model or "gpt-default",
                    duration_ms=ms,
                    error=f"GPT not connected — {combined_err}",
                )
            return AdapterResult(
                ok=False,
                text=proc.stdout.strip(),
                model=model or "gpt-default",
                duration_ms=ms,
                error=f"codex exit {proc.returncode}: {combined_err}",
            )

        text, new_thread_id, usage, complete = parse_codex_jsonl(proc.stdout, fallback_session_id=session_id)
        if project_tools:
            # The CLI can exit successfully even when Windows never launched the command.
            for line in proc.stdout.splitlines():
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict) or event.get("type") != "item.completed":
                    continue
                item = event.get("item") or {}
                if item.get("type") == "command_execution" and item.get("status") in ("failed", "declined"):
                    return AdapterResult(ok=False, text="", model=model, usage=usage, duration_ms=ms,
                        error="GPT could not read or verify the requested data. A read-only command failed.")
        if not text:
            raw_fallback = proc.stdout.strip()
            if raw_fallback and not raw_fallback.startswith("{"):
                text = raw_fallback
        if not text:
            return AdapterResult(
                ok=False,
                text="",
                usage=usage,
                model=model or "gpt-default",
                session_id=new_thread_id,
                duration_ms=ms,
                error="codex returned an empty response",
            )
        return AdapterResult(
            ok=True, complete=complete,
            text=text,
            usage=usage,
            model=model or "gpt-default",
            strength=effort,
            session_id=new_thread_id,
            duration_ms=ms,
        )


class FakeGPTAdapter:
    """
    Deterministic offline GPT adapter (GPT_MODE=fake).
    Never makes network or model calls. Marked `is_fake = True` so real projects never pass the merge gate on fake replies.
    """

    name = "gpt"
    is_fake = True

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def send(
        self,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "fake-gpt",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
    ) -> AdapterResult:
        self.calls.append({"role": role, "mode": mode, "model": model, "work_dir": work_dir, "prompt": prompt})
        if "PHASE: PLAN" in prompt or role == "plan":
            text = (
                "[FAKE GPT] Plan:\n"
                "1. Create a clean static page inside the project folder.\n"
                "2. Verify markup and text encoding."
            )
        elif "PHASE: REVIEW PLAN" in prompt or role == "review_plan":
            text = (
                "[FAKE GPT] Plan review looks clear and stays inside the project folder.\n"
                "SCORE: 8/10\n"
                "READY TO APPROVE"
            )
        elif "PHASE: BUILD" in prompt or role == "build":
            text = "[FAKE GPT] Simulated build step complete (no real model called)."
        elif "PHASE: REVIEW BUILD" in prompt or role == "review_build":
            if "â€”" in prompt or "TODO_BUG" in prompt:
                text = (
                    "[FAKE GPT] 1. index.html - broken UTF-8 character found - fix file encoding\n"
                    "SCORE: 5/10\n"
                    "NOT SAFE"
                )
            else:
                text = "[FAKE GPT] REASONS: none\nSCORE: 8/10\nSAFE TO MERGE"
        elif "PHASE: FIX" in prompt or role == "fix":
            text = "[FAKE GPT] Simulated fix complete (no real model called)."
        elif role == "speaker_summary":
            text = (
                "We don't agree yet. This is a [FAKE GPT] simulation. "
                "Please check the original replies before deciding."
            )
        else:
            text = "[FAKE GPT] Canned GPT reply (GPT_MODE=fake). Ready to review when Codex is connected."

        usage = {
            "input_tokens": max(1, len(prompt) // 4),
            "cache_read_tokens": 0,
            "output_tokens": max(1, len(text) // 4),
        }
        return AdapterResult(
            ok=True,
            text=text,
            usage=usage,
            model="fake-gpt",
            session_id=session_id or "fake-gpt-thread",
            duration_ms=1,
            is_fake=True,
        )


class AdapterRegistry:
    """Holds guarded adapters for claude, gemini, and gpt."""

    def __init__(
        self,
        adapters: dict[str, ModelAdapter] | None = None,
        *,
        gpt_mode: str | None = None,
    ) -> None:
        self.gpt_mode = get_gpt_mode(gpt_mode)
        raw: dict[str, ModelAdapter] = {
            "claude": ClaudeAdapter(),
            "gemini": GeminiAdapter(),
            "gpt": CodexAdapter() if self.gpt_mode == "codex" else FakeGPTAdapter(),
        }
        if adapters:
            raw.update(adapters)
        self._adapters: dict[str, GuardedAdapter] = {
            name: (ad if isinstance(ad, GuardedAdapter) else GuardedAdapter(ad))
            for name, ad in raw.items()
        }

    def get(self, agent: str) -> GuardedAdapter | None:
        return self._adapters.get(agent)

    def send(
        self,
        agent: str,
        prompt: str,
        role: str,
        mode: str,
        *,
        model: str = "",
        work_dir: str = "",
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
        project_folder: str | None = None,
        effort: str = "",
    ) -> AdapterResult:
        adapter = self._adapters.get(agent)
        if not adapter:
            return AdapterResult(ok=False, text="", model=model, strength=effort, error=f"Unknown agent: {agent}")
        return adapter.send(
            prompt=prompt,
            role=role,
            mode=mode,
            model=model,
            work_dir=work_dir,
            session_id=session_id,
            extra_dirs=extra_dirs,
            timeout_sec=timeout_sec,
            project_folder=project_folder,
            effort=effort,
        )
