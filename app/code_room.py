from __future__ import annotations

import hashlib
import os
import re
import secrets
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.protocol import is_secret_path

DEFAULT_VAULT_ROOT = Path(r"C:\ai-stack\Zilla Vault")
DEFAULT_STEP_NOTE = DEFAULT_VAULT_ROOT / "02 Projects" / "Tiny Agent.md"
DEFAULT_PRACTICE_FOLDER = Path(r"C:\ai-stack\track-d\tiny_agent")

CODE_TOKEN_HEADER = "X-SplitDeck-Code-Token"
ALLOWED_CODE_EXTENSIONS = frozenset({".py", ".txt", ".md", ".csv", ".json"})
SKIP_DIRS = frozenset({".git", "__pycache__", ".venv", "venv", ".pytest_cache", "node_modules", ".mypy_cache"})
MAX_FILE_BYTES = 512 * 1024


class SaveFileInput(BaseModel):
    folder: str = ""
    name: str = Field(..., min_length=1, max_length=260)
    content: str = ""
    expected_sha256: str | None = None
    force: bool = False
    create_only: bool = False


def _parse_host_header(raw_host: str) -> tuple[str, int | None]:
    raw = (raw_host or "").strip()
    if not raw:
        return "", None
    parsed = urlsplit(f"http://{raw}")
    return (parsed.hostname or "").lower(), parsed.port


def is_local_127_host(request: Request) -> bool:
    host_name, _ = _parse_host_header(request.headers.get("host", ""))
    return host_name == "127.0.0.1"


def require_code_room_request(request: Request, expected_token: str) -> None:
    """
    Safety gate for Run, Test, Save, Hint, and Done:
    - Host MUST be 127.0.0.1
    - Origin MUST be present, use http/https on 127.0.0.1, and match Host port
    - X-SplitDeck-Code-Token MUST match this server run's secret token
    """
    host_raw = request.headers.get("host", "")
    host_name, host_port = _parse_host_header(host_raw)
    if host_name != "127.0.0.1":
        raise HTTPException(
            status_code=403,
            detail="Code room actions are only allowed when SplitDeck runs on 127.0.0.1.",
        )

    origin_raw = (request.headers.get("origin") or "").strip()
    if not origin_raw:
        raise HTTPException(
            status_code=403,
            detail="Missing Origin header. Only SplitDeck's own page on 127.0.0.1 can use Code room.",
        )
    origin = urlsplit(origin_raw)
    origin_host = (origin.hostname or "").lower()
    origin_port = origin.port
    if origin.scheme not in ("http", "https") or origin_host != "127.0.0.1" or origin_port != host_port:
        raise HTTPException(
            status_code=403,
            detail="Blocked cross-origin request. Only SplitDeck on 127.0.0.1 is allowed.",
        )

    provided = (request.headers.get(CODE_TOKEN_HEADER) or "").strip()
    if not provided or not expected_token or not secrets.compare_digest(provided, expected_token):
        raise HTTPException(
            status_code=403,
            detail="Invalid or missing Code room key. Reload SplitDeck and try again.",
        )


def inject_code_token_meta(html: str, token: str) -> str:
    meta = f'  <meta name="splitdeck-code-token" content="{token}" />\n'
    if "</head>" in html:
        return html.replace("</head>", meta + "</head>", 1)
    return meta + html


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _is_within_real(candidate: Path, root_real: Path) -> bool:
    try:
        cand_real = Path(os.path.realpath(str(candidate)))
        return cand_real.is_relative_to(root_real)
    except (OSError, ValueError):
        return False


def _is_env_or_secret_name(name: str) -> bool:
    parts = [p for p in re.split(r"[/\\]+", name) if p]
    for part in parts:
        low = part.lower()
        if low == ".env" or low.startswith(".env.") or low.endswith(".env"):
            return True
    return is_secret_path(name)


def resolve_practice_folder(raw_folder: str | None, default_folder: Path) -> Path:
    text = (raw_folder or "").strip()
    if not text:
        return Path(os.path.realpath(str(default_folder)))
    if "\x00" in text:
        raise HTTPException(status_code=400, detail="Invalid folder path.")
    raw_parts = [p for p in re.split(r"[/\\]+", text) if p]
    if ".." in raw_parts:
        raise HTTPException(status_code=400, detail="Folder path cannot contain '..'.")
    if _is_env_or_secret_name(text):
        raise HTTPException(status_code=403, detail="Secret folders are not allowed.")
    return Path(os.path.realpath(str(Path(text).expanduser())))


def resolve_safe_practice_file(folder: Path, raw_name: str) -> tuple[Path, str]:
    """
    Strictly validates a relative file path inside the practice folder:
    - Refuses '..', drive letters, absolute paths, NUL bytes, .env/secret names
    - Allows ONLY .py, .txt, .md, .csv, .json
    - Refuses symlinks/junctions escaping the practice folder
    """
    name = (raw_name or "").strip()
    if not name or "\x00" in name:
        raise HTTPException(status_code=400, detail="File name is required.")
    if ":" in name or os.path.splitdrive(name)[0]:
        raise HTTPException(status_code=400, detail="Drive letters and colons are not allowed in file names.")
    if name.startswith(("/", "\\")):
        raise HTTPException(status_code=400, detail="Use a relative file name inside the practice folder.")

    parts = [p for p in re.split(r"[/\\]+", name) if p != ""]
    if not parts or any(p in (".", "..") for p in parts):
        raise HTTPException(status_code=400, detail="File name cannot contain '..' or '.' segments.")
    if any(p.startswith(".") for p in parts):
        raise HTTPException(status_code=403, detail="Hidden files and .env files are not allowed.")

    rel_posix = "/".join(parts)
    if _is_env_or_secret_name(rel_posix):
        raise HTTPException(status_code=403, detail="Secret and .env files are never allowed.")

    ext = Path(parts[-1]).suffix.lower()
    if ext not in ALLOWED_CODE_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Only .py, .txt, .md, .csv, and .json files are allowed here.",
        )

    root_real = Path(os.path.realpath(str(folder)))
    candidate = root_real.joinpath(*parts)

    # Check every ancestor and the candidate itself so symlinks/junctions out of the folder are blocked
    walk = root_real
    for seg in parts:
        walk = walk / seg
        if walk.is_symlink() or os.path.islink(str(walk)):
            if not _is_within_real(walk, root_real):
                raise HTTPException(status_code=403, detail="Links outside the practice folder are refused.")
            # Even if pointing inside, refuse links that point to disallowed/secret targets
            real_target = Path(os.path.realpath(str(walk)))
            if _is_env_or_secret_name(str(real_target)):
                raise HTTPException(status_code=403, detail="Links to secret files are refused.")
        if not _is_within_real(walk, root_real):
            raise HTTPException(status_code=403, detail="Path escapes the practice folder.")

    real_candidate = Path(os.path.realpath(str(candidate)))
    if not real_candidate.is_relative_to(root_real) or real_candidate == root_real:
        raise HTTPException(status_code=403, detail="Path escapes the practice folder.")

    return candidate, rel_posix


def list_practice_files(folder: Path) -> list[str]:
    root_real = Path(os.path.realpath(str(folder)))
    if not root_real.is_dir():
        return []
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root_real, followlinks=False):
        cur = Path(dirpath)
        # Prune skipped/hidden/escaping directories
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            if d in SKIP_DIRS or d.startswith("."):
                continue
            sub = cur / d
            if sub.is_symlink() or not _is_within_real(sub, root_real):
                continue
            kept_dirs.append(d)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            if fname.startswith("."):
                continue
            full = cur / fname
            if full.is_symlink() or not full.is_file():
                continue
            if not _is_within_real(full, root_real):
                continue
            rel = full.relative_to(root_real).as_posix()
            if _is_env_or_secret_name(rel):
                continue
            if full.suffix.lower() not in ALLOWED_CODE_EXTENSIONS:
                continue
            found.append(rel)
    found.sort(key=lambda s: (s.count("/"), s.lower()))
    return found


def list_vault_notes(vault_root: Path, default_note: Path) -> list[dict[str, str]]:
    notes: list[dict[str, str]] = []
    seen: set[str] = set()
    root_real = Path(os.path.realpath(str(vault_root)))

    def add_note(path: Path) -> None:
        if not path.is_file() or path.suffix.lower() != ".md":
            return
        if _is_env_or_secret_name(path.name):
            return
        real_p = Path(os.path.realpath(str(path)))
        if str(real_p).lower() in seen:
            return
        seen.add(str(real_p).lower())
        try:
            label = real_p.relative_to(root_real).as_posix()
        except ValueError:
            label = real_p.name
        notes.append({"label": label, "path": str(real_p), "name": real_p.stem})

    add_note(default_note)
    for sub_name in ("02 Projects", "03 Ideas"):
        sub_dir = root_real / sub_name
        if not sub_dir.is_dir():
            continue
        for item in sorted(sub_dir.glob("*.md"), key=lambda p: p.name.lower()):
            if item.is_symlink() or not _is_within_real(item, root_real):
                continue
            add_note(item)
    return notes


def resolve_safe_step_note(raw_note: str | None, vault_root: Path, default_note: Path) -> Path:
    text = (raw_note or "").strip()
    if not text:
        return default_note
    if "\x00" in text or ".." in [p for p in re.split(r"[/\\]+", text) if p]:
        raise HTTPException(status_code=400, detail="Invalid note path.")
    if _is_env_or_secret_name(text):
        raise HTTPException(status_code=403, detail="Secret files cannot be opened as notes.")

    vault_real = Path(os.path.realpath(str(vault_root)))
    candidate = Path(text)
    if not candidate.is_absolute():
        candidate = vault_real / text

    if candidate.suffix.lower() != ".md":
        raise HTTPException(status_code=400, detail="Only .md notes can be opened for today's step.")

    cand_real = Path(os.path.realpath(str(candidate)))
    default_real = Path(os.path.realpath(str(default_note)))
    if cand_real != default_real and not cand_real.is_relative_to(vault_real):
        raise HTTPException(status_code=403, detail="Notes must stay inside your Zilla Vault folder.")
    return cand_real


def parse_today_step(note_path: Path) -> dict[str, Any]:
    project_name = note_path.stem
    if not note_path.is_file():
        return {
            "exists": False,
            "note_path": str(note_path),
            "note_name": note_path.name,
            "project_name": project_name,
            "step_number": None,
            "step_text": "",
            "all_steps_done": False,
        }

    text = note_path.read_text(encoding="utf-8", errors="replace")
    in_steps = False
    found_steps_heading = False
    open_step = ""
    any_step = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if re.match(r"^##\s+Steps\b", line, re.I):
            in_steps = True
            found_steps_heading = True
            continue
        if in_steps and re.match(r"^##\s+", line):
            break
        if not in_steps:
            continue
        m_open = re.match(r"^[-*]\s+\[\s\]\s+(.+)$", line)
        if m_open:
            any_step = True
            open_step = m_open.group(1).strip()
            break
        if re.match(r"^[-*]\s+\[[xX]\]\s+(.+)$", line):
            any_step = True

    clean_step = re.sub(r"\*\*([^*]+)\*\*", r"\1", open_step).strip()
    step_num: int | None = None
    m_num = re.match(r"^(\d+)\s*[.):-]", clean_step)
    if m_num:
        step_num = int(m_num.group(1))

    return {
        "exists": True,
        "note_path": str(note_path),
        "note_name": note_path.name,
        "project_name": project_name,
        "step_number": step_num,
        "step_text": clean_step,
        "all_steps_done": bool(found_steps_heading and any_step and not clean_step),
    }


def register_code_room_routes(
    app: FastAPI,
    *,
    token: str,
    config: dict[str, Any] | None = None,
    **_deps: Any,
) -> dict[str, Any]:
    cfg = dict(config or {})
    vault_root = Path(cfg.get("vault_root") or DEFAULT_VAULT_ROOT)
    default_note = Path(cfg.get("default_note") or (vault_root / "02 Projects" / "Tiny Agent.md"))
    default_folder = Path(cfg.get("default_folder") or DEFAULT_PRACTICE_FOLDER)

    @app.get("/api/code/status")
    def code_room_status(request: Request) -> dict[str, Any]:
        can_run = is_local_127_host(request)
        return {
            "ok": True,
            "can_run": can_run,
            "default_note": str(default_note),
            "default_folder": str(default_folder),
            "vault_root": str(vault_root),
        }

    @app.get("/api/code/step")
    def get_code_step(note: str = Query(default="")) -> dict[str, Any]:
        note_path = resolve_safe_step_note(note, vault_root, default_note)
        parsed = parse_today_step(note_path)
        return {
            "ok": True,
            **parsed,
            "available_notes": list_vault_notes(vault_root, default_note),
        }

    @app.get("/api/code/files")
    def get_code_files(folder: str = Query(default="")) -> dict[str, Any]:
        folder_path = resolve_practice_folder(folder, default_folder)
        return {
            "ok": True,
            "folder": str(folder_path),
            "exists": folder_path.is_dir(),
            "files": list_practice_files(folder_path),
        }

    @app.get("/api/code/file")
    def read_code_file(folder: str = Query(default=""), name: str = Query(...)) -> dict[str, Any]:
        folder_path = resolve_practice_folder(folder, default_folder)
        target, rel_name = resolve_safe_practice_file(folder_path, name)
        if not target.is_file():
            raise HTTPException(status_code=404, detail=f"File not found: {rel_name}")
        raw_bytes = target.read_bytes()
        if len(raw_bytes) > MAX_FILE_BYTES:
            raise HTTPException(status_code=400, detail="File is too large for the practice editor.")
        try:
            content = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(status_code=400, detail="File is not UTF-8 text.") from exc
        return {
            "ok": True,
            "folder": str(folder_path),
            "name": rel_name,
            "content": content,
            "sha256": _sha256_bytes(raw_bytes),
            "mtime_ns": target.stat().st_mtime_ns,
        }

    @app.post("/api/code/file")
    def save_code_file(request: Request, body: SaveFileInput):
        require_code_room_request(request, token)
        folder_path = resolve_practice_folder(body.folder, default_folder)
        target, rel_name = resolve_safe_practice_file(folder_path, body.name)
        new_bytes = body.content.encode("utf-8")
        if len(new_bytes) > MAX_FILE_BYTES:
            raise HTTPException(status_code=400, detail="File is too large for the practice editor.")

        if target.exists():
            if target.is_dir():
                raise HTTPException(status_code=400, detail="Target path is a folder, not a file.")
            if body.create_only:
                return JSONResponse(
                    status_code=409,
                    content={"ok": False, "conflict": True, "detail": f"{rel_name} already exists."},
                )
            disk_bytes = target.read_bytes()
            disk_sha = _sha256_bytes(disk_bytes)
            if body.expected_sha256 is not None and disk_sha != body.expected_sha256 and not body.force:
                return JSONResponse(
                    status_code=409,
                    content={
                        "ok": False,
                        "conflict": True,
                        "detail": "File changed outside SplitDeck. Save over it?",
                        "disk_sha256": disk_sha,
                        "disk_content": disk_bytes.decode("utf-8", errors="replace"),
                    },
                )

        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(new_bytes)
        return {
            "ok": True,
            "folder": str(folder_path),
            "name": rel_name,
            "sha256": _sha256_bytes(new_bytes),
            "mtime_ns": target.stat().st_mtime_ns,
        }

    return {
        "token": token,
        "vault_root": vault_root,
        "default_note": default_note,
        "default_folder": default_folder,
    }
