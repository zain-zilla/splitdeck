from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from app.adapters import AdapterRegistry, AdapterResult, ModelAdapter
from app.protocol import is_secret_path

SKIP_DIRS = {".git", ".venv", "node_modules", "__pycache__", ".pytest_cache"}
BINARY_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svgz",
    ".pdf", ".zip", ".tar", ".gz", ".7z", ".rar",
    ".exe", ".dll", ".so", ".dylib", ".bin", ".obj", ".o", ".a", ".lib",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp3", ".wav", ".ogg", ".flac", ".mp4", ".mov", ".avi", ".mkv",
    ".db", ".db-wal", ".db-shm", ".sqlite", ".sqlite3", ".pyc", ".pyd",
}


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


@dataclass
class ReviewSnapshot:
    text: str
    shown_files: list[str] = field(default_factory=list)
    not_shown_files: list[str] = field(default_factory=list)
    cut_or_omitted_changed_files: list[str] = field(default_factory=list)
    incomplete: bool = False
    incomplete_reason: str = ""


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


def _iter_project_files(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    files: list[Path] = []
    for p in sorted(root.rglob("*")):
        if p.is_dir():
            continue
        rel_parts = p.relative_to(root).parts
        if any(part in SKIP_DIRS for part in rel_parts):
            continue
        files.append(p)
    return files


def capture_folder_manifest(folder: str) -> dict[str, str]:
    """Captures a relative-path -> sha256 manifest of non-secret files before/after a build or fix."""
    root = Path(folder)
    manifest: dict[str, str] = {}
    for p in _iter_project_files(root):
        if is_secret_path(str(p)):
            continue
        rel = p.relative_to(root).as_posix()
        try:
            digest = hashlib.sha256(p.read_bytes()).hexdigest()
        except OSError:
            continue
        manifest[rel] = digest
    return manifest


def diff_folder_manifests(before: dict[str, str], after: dict[str, str]) -> list[str]:
    """Returns sorted relative paths created or modified between two folder manifests."""
    return sorted(rel for rel, digest in after.items() if before.get(rel) != digest)


def _read_text_safely(path: Path) -> tuple[bool, str, str]:
    if path.suffix.lower() in BINARY_EXTS:
        return False, "", "binary file type"
    try:
        raw = path.read_bytes()
    except OSError as exc:
        return False, "", f"unreadable ({exc})"
    if b"\x00" in raw:
        return False, "", "binary content"
    try:
        return True, raw.decode("utf-8"), ""
    except UnicodeDecodeError:
        return True, raw.decode("utf-8", errors="replace"), ""


def build_review_snapshot(
    folder: str,
    *,
    changed_files: list[str] | None = None,
    max_unchanged_files: int = 12,
    max_chars_per_unchanged_file: int = 3500,
    max_changed_file_chars: int | None = None,
) -> ReviewSnapshot:
    """
    Builds a review snapshot for checkers:
    - Includes the FULL content of every text file the build changed (any text/code type: .cs, .tsx, .py, etc.).
    - Lists any files not shown in full under `--- FILES NOT SHOWN ---`.
    - Marks `incomplete=True` if ANY changed file was cut (truncated) or left out (binary/unreadable/secret),
      so the merge gate stays closed and says 'review incomplete'.
    """
    root = Path(folder)
    if not root.is_dir():
        return ReviewSnapshot(text="(Project folder does not exist yet.)")

    all_files = _iter_project_files(root)
    changed_set = {Path(f).as_posix() for f in (changed_files or [])}

    changed_paths: list[tuple[str, Path]] = []
    unchanged_paths: list[tuple[str, Path]] = []
    secret_skipped: list[str] = []

    for p in all_files:
        rel = p.relative_to(root).as_posix()
        if is_secret_path(str(p)):
            secret_skipped.append(rel)
            continue
        if rel in changed_set:
            changed_paths.append((rel, p))
        else:
            unchanged_paths.append((rel, p))

    parts: list[str] = []
    shown_files: list[str] = []
    not_shown_files: list[str] = []
    cut_or_omitted_changed: list[str] = []

    # 1. Every changed file gets FULL content (unless cut by explicit cap or unreadable/binary).
    for rel, p in changed_paths:
        is_text, content, reason = _read_text_safely(p)
        if not is_text:
            cut_or_omitted_changed.append(f"{rel} ({reason})")
            not_shown_files.append(f"{rel} (changed; left out: {reason})")
            continue
        if max_changed_file_chars is not None and len(content) > max_changed_file_chars:
            cut_content = content[:max_changed_file_chars]
            parts.append(
                f"--- CHANGED FILE: {rel} [TRUNCATED at {max_changed_file_chars}/{len(content)} chars] ---\n{cut_content}"
            )
            cut_or_omitted_changed.append(f"{rel} (truncated at {max_changed_file_chars}/{len(content)} chars)")
            not_shown_files.append(f"{rel} (changed; cut at {max_changed_file_chars}/{len(content)} chars)")
            continue
        parts.append(f"--- CHANGED FILE: {rel} ---\n{content}")
        shown_files.append(rel)

    # Check if any requested changed file was a secret path or missing on disk
    seen_changed_rels = {rel for rel, _ in changed_paths}
    for rel in sorted(changed_set - seen_changed_rels):
        if rel in secret_skipped:
            cut_or_omitted_changed.append(f"{rel} (secret path redacted)")
            not_shown_files.append(f"{rel} (changed; redacted secret path)")
        else:
            cut_or_omitted_changed.append(f"{rel} (missing on disk)")
            not_shown_files.append(f"{rel} (changed; missing on disk)")

    # 2. Unchanged files up to budget; any remaining or truncated unchanged files are listed under FILES NOT SHOWN.
    unchanged_shown_count = 0
    for rel, p in unchanged_paths:
        if unchanged_shown_count >= max_unchanged_files:
            not_shown_files.append(f"{rel} (unchanged; omitted beyond {max_unchanged_files}-file budget)")
            continue
        is_text, content, reason = _read_text_safely(p)
        if not is_text:
            not_shown_files.append(f"{rel} (unchanged; {reason})")
            continue
        if len(content) > max_chars_per_unchanged_file:
            parts.append(
                f"--- FILE: {rel} [unchanged; truncated at {max_chars_per_unchanged_file}/{len(content)} chars] ---\n"
                f"{content[:max_chars_per_unchanged_file]}"
            )
            not_shown_files.append(f"{rel} (unchanged; truncated at {max_chars_per_unchanged_file}/{len(content)} chars)")
        else:
            parts.append(f"--- FILE: {rel} ---\n{content}")
            shown_files.append(rel)
        unchanged_shown_count += 1

    if not_shown_files:
        listing = "\n".join(f"- {item}" for item in not_shown_files)
        parts.append(f"--- FILES NOT SHOWN ---\n{listing}")

    text = "\n\n".join(parts) if parts else "(No readable text files found yet in project folder.)"
    incomplete = len(cut_or_omitted_changed) > 0
    incomplete_reason = (
        "changed file(s) cut or left out: " + ", ".join(cut_or_omitted_changed)
        if incomplete
        else ""
    )
    return ReviewSnapshot(
        text=text,
        shown_files=shown_files,
        not_shown_files=not_shown_files,
        cut_or_omitted_changed_files=cut_or_omitted_changed,
        incomplete=incomplete,
        incomplete_reason=incomplete_reason,
    )


def read_project_snapshot(folder: str, max_files: int = 12, max_chars_per_file: int = 3500) -> str:
    """Backwards-compatible helper returning the formatted snapshot text for all text/code file types."""
    return build_review_snapshot(
        folder,
        changed_files=None,
        max_unchanged_files=max_files,
        max_chars_per_unchanged_file=max_chars_per_file,
    ).text
