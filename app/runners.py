from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from app.adapters import AdapterRegistry, AdapterResult, ModelAdapter
from app.protocol import is_secret_path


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
    is_fake: bool = False

    @classmethod
    def from_adapter_result(cls, res: AdapterResult) -> "RunResult":
        usage = res.usage or {}
        return cls(
            ok=res.ok,
            text=res.text,
            model=res.model,
            session_id=res.session_id,
            input_tokens=int(usage.get("input_tokens") or 0),
            cache_read_tokens=int(usage.get("cache_read_tokens") or 0),
            output_tokens=int(usage.get("output_tokens") or 0),
            duration_ms=res.duration_ms,
            error=res.error,
            is_fake=res.is_fake,
        )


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
    Backwards-compatible runner facade backed by the unified guarded AdapterRegistry.
    Drives locally signed-in `claude`, `agy` (Gemini), and `codex` (or FakeGPT when GPT_MODE=fake).
    """

    def __init__(
        self,
        registry: AdapterRegistry | None = None,
        *,
        gpt_mode: str | None = None,
        adapters: dict[str, ModelAdapter] | None = None,
    ) -> None:
        self.registry = registry or AdapterRegistry(adapters=adapters, gpt_mode=gpt_mode)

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
        *,
        role: str = "chat",
        project_folder: str | None = None,
    ) -> RunResult:
        mode = "write" if allow_edits else "read-only"
        res = self.registry.send(
            agent=agent,
            prompt=prompt,
            role=role,
            mode=mode,
            model=model,
            work_dir=work_dir,
            session_id=session_id,
            extra_dirs=extra_dirs,
            timeout_sec=timeout_sec,
            project_folder=project_folder,
        )
        return RunResult.from_adapter_result(res)


def read_project_snapshot(folder: str, max_files: int = 12, max_chars_per_file: int = 3500) -> str:
    """Reads small non-secret text files inside the project folder so reviewers can check builds in read-only mode."""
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
        if is_secret_path(str(p)):
            continue
        try:
            content = p.read_text(encoding="utf-8", errors="replace")[:max_chars_per_file]
        except OSError:
            continue
        rel = p.relative_to(root)
        parts.append(f"--- FILE: {rel} ---\n{content}")
        count += 1
    return "\n\n".join(parts) if parts else "(No readable text files found yet in project folder.)"
