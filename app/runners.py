from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


@dataclass
class RunResult:
    ok: bool
    text: str
    model: str
    session_id: str = ""
    input_tokens: int = 0
    cache_read_tokens: int = 0
    output_tokens: int = 0
    duration_ms: int = 0
    error: str = ""


class AgentRunner(Protocol):
    def run(
        self,
        agent: str,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool,
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
    ) -> RunResult: ...


class CliAgentRunner:
    """
    Drives the user's locally installed, already-signed-in `claude` and `agy` CLIs.
    Zero API keys stored; respects read-only plan mode until explicitly approved.
    """

    def run(
        self,
        agent: str,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool,
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        timeout_sec: int = 300,
    ) -> RunResult:
        if agent == "claude":
            return self._run_claude(prompt, model, work_dir, allow_edits, session_id, extra_dirs, timeout_sec)
        if agent == "gemini":
            return self._run_agy(prompt, model, work_dir, allow_edits, session_id, extra_dirs, timeout_sec)
        return RunResult(ok=False, text="", model=model, error=f"Unknown agent: {agent}")

    def _run_claude(
        self,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool,
        session_id: str,
        extra_dirs: list[str] | None,
        timeout_sec: int,
    ) -> RunResult:
        exe = shutil.which("claude")
        if not exe:
            return RunResult(ok=False, text="", model=model, error="claude CLI not found on PATH")

        perm = "acceptEdits" if allow_edits else "plan"
        cmd = [
            exe,
            "-p",
            "--output-format",
            "json",
            "--permission-mode",
            perm,
            "--disable-slash-commands",
        ]
        if model:
            cmd.extend(["--model", model])
        if session_id:
            cmd.extend(["--resume", session_id])
        for d in (extra_dirs or []):
            if d and Path(d).exists():
                cmd.extend(["--add-dir", d])

        cwd = work_dir if (allow_edits and Path(work_dir).is_dir()) else tempfile.mkdtemp(prefix="trio-ro-")
        started = time.perf_counter()
        try:
            proc = subprocess.run(
                cmd,
                input=prompt,
                text=True,
                encoding="utf-8",
                errors="replace",
                capture_output=True,
                cwd=cwd,
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return RunResult(
                ok=False,
                text="",
                model=model,
                duration_ms=int((time.perf_counter() - started) * 1000),
                error=f"claude timed out after {timeout_sec}s",
            )
        ms = int((time.perf_counter() - started) * 1000)
        if proc.returncode != 0:
            return RunResult(
                ok=False,
                text=proc.stdout.strip(),
                model=model,
                duration_ms=ms,
                error=f"claude exit {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:400]}",
            )

        raw = proc.stdout.strip()
        try:
            data = json.loads(raw)
            usage = data.get("usage") or {}
            return RunResult(
                ok=True,
                text=str(data.get("result") or "").strip(),
                model=model,
                session_id=str(data.get("session_id") or session_id),
                input_tokens=int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0),
                cache_read_tokens=int(usage.get("cache_read_input_tokens") or 0),
                output_tokens=int(usage.get("output_tokens") or 0),
                duration_ms=ms,
            )
        except json.JSONDecodeError:
            return RunResult(ok=bool(raw), text=raw, model=model, session_id=session_id, duration_ms=ms)

    def _run_agy(
        self,
        prompt: str,
        model: str,
        work_dir: str,
        allow_edits: bool,
        session_id: str,
        extra_dirs: list[str] | None,
        timeout_sec: int,
    ) -> RunResult:
        exe = shutil.which("agy")
        if not exe:
            return RunResult(ok=False, text="", model=model, error="agy (Antigravity CLI) not found on PATH")

        # Important: agy ignores stdin when -p is passed, so we NEVER pass -p here.
        mode = "accept-edits" if allow_edits else "plan"
        cmd = [exe, "--mode", mode, "--disable-slash-commands", "--output-format", "text"]
        if model and model != "gemini-default":
            cmd.extend(["--model", model])
        if session_id:
            cmd.extend(["--conversation", session_id])
        for d in (extra_dirs or []):
            if d and Path(d).exists():
                cmd.extend(["--add-dir", d])

        cwd = work_dir if (allow_edits and Path(work_dir).is_dir()) else tempfile.mkdtemp(prefix="trio-agy-ro-")
        started = time.perf_counter()
        try:
            proc = subprocess.run(
                cmd,
                input=prompt,
                text=True,
                encoding="utf-8",
                errors="replace",
                capture_output=True,
                cwd=cwd,
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return RunResult(
                ok=False,
                text="",
                model=model,
                duration_ms=int((time.perf_counter() - started) * 1000),
                error=f"agy timed out after {timeout_sec}s",
            )
        ms = int((time.perf_counter() - started) * 1000)
        out = proc.stdout.strip()
        if proc.returncode != 0 or not out:
            err = (proc.stderr or out or "empty response").strip()[:400]
            return RunResult(ok=False, text=out, model=model, duration_ms=ms, error=f"agy exit {proc.returncode}: {err}")
        return RunResult(ok=True, text=out, model=model, session_id=session_id, duration_ms=ms)


def read_project_snapshot(folder: str, max_files: int = 12, max_chars_per_file: int = 3500) -> str:
    """Reads small text files inside the project folder so Gemini can review the actual build in read-only mode."""
    root = Path(folder)
    if not root.is_dir():
        return "(Project folder does not exist yet.)"
    skip_dirs = {".git", ".venv", "node_modules", "__pycache__", ".pytest_cache"}
    text_exts = {".html", ".css", ".js", ".ts", ".py", ".md", ".json", ".txt", ".ps1", ".yml", ".yaml"}
    parts: list[str] = []
    count = 0
    for p in sorted(root.rglob("*")):
        if count >= max_files:
            break
        if p.is_dir() or any(part in skip_dirs for part in p.parts):
            continue
        if p.suffix.lower() not in text_exts:
            continue
        if p.name.lower().startswith(".env") or "secret" in p.name.lower():
            continue
        try:
            content = p.read_text(encoding="utf-8", errors="replace")[:max_chars_per_file]
        except OSError:
            continue
        rel = p.relative_to(root)
        parts.append(f"--- FILE: {rel} ---\n{content}")
        count += 1
    return "\n\n".join(parts) if parts else "(No readable text files found yet in project folder.)"
