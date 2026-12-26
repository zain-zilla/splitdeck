from __future__ import annotations

import secrets
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request

DEFAULT_VAULT_ROOT = Path(r"C:\ai-stack\Zilla Vault")
DEFAULT_STEP_NOTE = DEFAULT_VAULT_ROOT / "02 Projects" / "Tiny Agent.md"
DEFAULT_PRACTICE_FOLDER = Path(r"C:\ai-stack\track-d\tiny_agent")

CODE_TOKEN_HEADER = "X-SplitDeck-Code-Token"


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

    return {
        "token": token,
        "vault_root": vault_root,
        "default_note": default_note,
        "default_folder": default_folder,
    }
