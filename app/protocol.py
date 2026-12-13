from __future__ import annotations

import re
from pathlib import Path
from typing import Any

SECRETS_RE = re.compile(r"(^|[\\/])(\.env(\.|$)|.*secret.*|.*credential.*|.*\.(pem|key)$)", re.I)
MISSING_RE = re.compile(r"^\s*(?:[-*]\s*)?MISSING\s*:\s*(.+?)\s*$", re.I | re.M)
SCORE_RE = re.compile(r"\bSCORE\s*:\s*(\d{1,2})\s*/\s*10\b", re.I)
FALLBACK_SCORE_RE = re.compile(r"\b(\d{1,2})\s*/\s*10\b")


def choose_model(agent: str, phase: str, text: str = "") -> str:
    """Auto model sizing to stretch subscription rate limits (Sonnet/Haiku/Flash first, Opus only on request)."""
    low = text.lower()
    if agent == "claude":
        if "@opus" in low:
            return "opus"
        if phase in ("quick", "summary", "check_small") or (phase == "chat" and len(text) < 160):
            return "haiku"
        return "sonnet"
    # Gemini via agy: empty string uses the user's configured default fast/pro model unless explicitly requested.
    return "gemini-default"


def is_secret_path(path_str: str) -> bool:
    return bool(SECRETS_RE.search(path_str.replace("/", "\\")))


def is_within_allowed_folders(target: str, project_folder: str, extra_folders: list[str]) -> bool:
    """Folder-boundary guard: returns True only if target resolves inside project_folder or an approved extra folder."""
    try:
        target_p = Path(target).expanduser().resolve()
    except OSError:
        return False
    allowed_roots = [project_folder, *extra_folders]
    for root in allowed_roots:
        if not root:
            continue
        try:
            root_p = Path(root).expanduser().resolve()
            target_p.relative_to(root_p)
            return True
        except (ValueError, OSError):
            continue
    return False


def extract_missing_questions(text: str) -> list[str]:
    """Extracts every `MISSING: <question>` line emitted by a model."""
    seen: set[str] = set()
    out: list[str] = []
    for match in MISSING_RE.finditer(text or ""):
        q = match.group(1).strip()
        if q and q.lower() not in seen:
            seen.add(q.lower())
            out.append(q)
    return out


def extract_score(text: str) -> int | None:
    """Extracts a 0–10 review score (prefers explicit `SCORE: X/10`)."""
    m = SCORE_RE.search(text or "") or FALLBACK_SCORE_RE.search(text or "")
    if not m:
        return None
    val = int(m.group(1))
    return val if 0 <= val <= 10 else None


def format_messages(messages: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for m in messages:
        tag = m["sender"].upper()
        if m.get("kind") and m["kind"] != "chat":
            tag = f"{tag} ({m['kind']})"
        lines.append(f"[{tag} #{m['id']}]:\n{m['content']}")
    return "\n\n".join(lines)


def build_delta_prompt(
    agent: str,
    phase: str,
    project: dict[str, Any],
    all_messages: list[dict[str, Any]],
    last_seen_msg_id: int,
    extra_instruction: str = "",
) -> tuple[str, int, int]:
    """
    Builds a delta-only prompt containing ONLY messages this agent has not seen yet.
    Returns (prompt_text, delta_chars, full_history_chars) so savings are measured honestly.
    """
    unseen = [m for m in all_messages if m["id"] > last_seen_msg_id]
    delta_block = format_messages(unseen) if unseen else "(No new messages since your last turn.)"
    full_block = format_messages(all_messages)

    role_rules = (
        f"You are {agent.upper()} working inside SplitDeck with Zilla and the other model.\n"
        f"Project: {project['name']}\n"
        f"Project folder (stay strictly inside this folder): {project['folder']}\n"
        "RULES:\n"
        "1. NEVER invent facts, prices, addresses, opening hours, URLs, or personal details not given by Zilla.\n"
        "   For anything unknown, output a line starting with: MISSING: <short question for Zilla>\n"
        "2. Never read, print, or touch .env files, passwords, or API keys.\n"
        "3. Keep answers concise, structured, and plain English.\n"
    )

    if phase == "plan":
        role_rules += (
            "PHASE: PLAN (read-only — do NOT edit or create files yet).\n"
            "Write a short, concrete step-by-step plan and list every file you will create/edit.\n"
            "Emit `MISSING: <question>` for any business fact you would otherwise have to guess.\n"
        )
    elif phase == "review_plan":
        role_rules += (
            "PHASE: REVIEW PLAN (read-only — do NOT edit files or run commands).\n"
            "Check the plan for gaps, risks, folder-boundary violations, or invented facts.\n"
            "Emit `MISSING: <question>` for any unverified assumption.\n"
            "End with `SCORE: X/10` and either `READY TO APPROVE` or `REVISE PLAN`.\n"
        )
    elif phase == "build":
        role_rules += (
            "PHASE: BUILD (approved by Zilla).\n"
            "Build ONLY inside the project folder above. Do not touch files outside it.\n"
            "Use Zilla's answered MISSING facts; emit `MISSING: <question>` if any fact is still unknown.\n"
            "Summarize what files you created/edited and how you verified them.\n"
        )
    elif phase == "review_build":
        role_rules += (
            "PHASE: REVIEW BUILD (read-only — do NOT edit files or run commands).\n"
            "Inspect the build summary and files/diff below for bugs, broken characters, missing requirements, or invented facts.\n"
            "List concrete numbered issues (`1. file - problem - fix`) or `none`.\n"
            "End with `SCORE: X/10` and a final line of exactly `SAFE TO MERGE` or `NOT SAFE`.\n"
        )
    elif phase == "fix":
        role_rules += (
            "PHASE: FIX (triggered by Zilla pressing F).\n"
            "Fix ONLY the issues listed in the latest review, inside the project folder. Summarize what you fixed.\n"
        )

    if extra_instruction:
        role_rules += f"\nEXTRA CONTEXT:\n{extra_instruction.strip()}\n"

    prompt = (
        f"{role_rules}\n"
        f"===== NEW MESSAGES SINCE YOUR LAST TURN (delta only) =====\n"
        f"{delta_block}\n"
        f"===== END NEW MESSAGES =====\n"
    )
    full_prompt_equivalent = (
        f"{role_rules}\n"
        f"===== FULL HISTORY =====\n"
        f"{full_block}\n"
        f"===== END FULL HISTORY =====\n"
    )
    return prompt, len(prompt), len(full_prompt_equivalent)
