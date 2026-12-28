from __future__ import annotations

import re
from pathlib import Path
from typing import Any

SECRETS_RE = re.compile(r"(^|[\\/])(\.env(\.|$)|.*secret.*|.*credential.*|.*\.(pem|key)$)", re.I)
SECRET_VALUE_RE = re.compile(
    r"("
    r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b"
    r"|\bsk_[A-Za-z0-9_-]{16,}\b"
    r"|\bAIza[0-9A-Za-z_-]{20,}\b"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}\b"
    r"|\bxox[baprs]-[A-Za-z0-9-]{16,}\b"
    r"|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"
    r"|(?:^|\n)\s*(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|ELEVENLABS_API_KEY)\s*=\s*\S+"
    r")"
)
MISSING_RE = re.compile(r"^\s*(?:[-*]\s*)?MISSING\s*:\s*(.+?)\s*$", re.I | re.M)
_MISSING_LINE_PREFIX_RE = re.compile(
    r"^([ \t]*(?:>\s*)?(?:(?:[-*+]|\d+[.)])[ \t]+)?)"
    r"(?:(?:\*\*|__)\s*MISSING\s*:\s*(?:\*\*|__)"
    r"|(?:\*\*|__)\s*MISSING\s*(?:\*\*|__)\s*:"
    r"|`\s*MISSING\s*:`"
    r"|MISSING\s*:)[ \t]*"
)
_MISSING_WRAPPED_BOLD_RE = re.compile(
    r"^([ \t]*(?:>\s*)?(?:(?:[-*+]|\d+[.)])[ \t]+)?)(\*\*|__)MISSING\s*:\s*(?=.+\2)"
)
_MISSING_INLINE_UPPER_RE = re.compile(
    r"(?<=[\s(\[\u2014-])(?:\*\*MISSING:\*\*|\*\*MISSING\*\*:|`MISSING:`|MISSING:)[ \t]*"
)
WORK_MISSING_PHASES = ("plan", "review_plan", "build", "review_build", "fix")
SCORE_RE = re.compile(r"\bSCORE\s*:\s*(\d{1,2})\s*/\s*10\b", re.I)
FALLBACK_SCORE_RE = re.compile(r"\b(\d{1,2})\s*/\s*10\b")
MENTION_RE = re.compile(r"^\s*@(claude|gemini|gpt|all|both|note)(?:\s+(.*)|\s*$)", re.I | re.S)

VALID_AGENTS = ("claude", "gemini", "gpt")
VALID_CHECKER_VALUES = ("claude", "gemini", "gpt", "none")

DEFAULT_V02_ROLES: dict[str, str] = {
    "planner": "claude",
    "builder": "gemini",
    "checker_1": "claude",
    "checker_2": "gpt",
}
DEFAULT_SPEAKER = "claude"
LEGACY_DEFAULT_SPEAKER = "gemini"
DEFAULT_CHAT_TARGET = "gpt"
RECAP_MAX_CHARS = 12_000
QUICK_CHAT_NO_TOOLS_RULE = (
    "4. Quick chat has no web or file tools. If you need to read a file or check the web "
    "to answer accurately, say so clearly instead of guessing.\n"
    "   You can still make things inside your answer. If Zilla asks for a web page, a small game, an animation or a drawing, "
    "do not say that you cannot create files. Write one complete page in a single ```html block, with all style and script inside it "
    "and nothing loaded from the internet. SplitDeck shows it at the side with one press.\n"
)

LEGACY_V01_ROLES: dict[str, str] = {
    "planner": "claude",
    "builder": "claude",
    "checker_1": "gemini",
    "checker_2": "none",
}

SELF_CHECK_WARNING = "This AI is checking its own work"


def choose_model(agent: str, phase: str, text: str = "") -> str:
    """Auto model sizing to stretch subscription rate limits (Sonnet/Haiku/Flash first, Opus only on request)."""
    low = text.lower()
    if agent == "claude":
        if phase in ("coach_explain", "coach_where"):
            return "haiku"
        if "@opus" in low:
            return "opus"
        if phase in ("quick", "summary", "speaker_summary", "check_small") or (phase == "chat" and len(text) < 160):
            return "haiku"
        return "sonnet"
    if agent == "gpt":
        return "gpt-default"
    # Gemini via agy: default fast/pro model configured in user's profile.
    return "gemini-default"


def is_secret_path(path_str: str) -> bool:
    return bool(SECRETS_RE.search(path_str.replace("/", "\\")))


def contains_secret_material(text: str) -> bool:
    """Returns True if text appears to contain raw API keys, private keys, or .env key assignments."""
    return bool(SECRET_VALUE_RE.search(text or ""))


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


def check_role_warnings(roles: dict[str, str]) -> list[str]:
    """Warns clearly if the same AI is assigned as both builder and an enabled checker."""
    builder = (roles.get("builder") or "").strip().lower()
    if not builder or builder == "none":
        return []
    checkers = [
        (roles.get("checker_1") or "").strip().lower(),
        (roles.get("checker_2") or "").strip().lower(),
    ]
    if any(c == builder for c in checkers if c and c != "none"):
        return [SELF_CHECK_WARNING]
    return []


def enabled_checkers(roles: dict[str, str]) -> list[str]:
    """Returns ordered, deduplicated list of enabled checker agents for a project."""
    out: list[str] = []
    for key in ("checker_1", "checker_2"):
        val = (roles.get(key) or "").strip().lower()
        if val in VALID_AGENTS and val not in out:
            out.append(val)
    return out


def parse_chat_target(text: str, explicit_target: str | None = None) -> tuple[str, str]:
    """
    Resolves who should receive a chat message.
    - Leading @claude / @gemini / @gpt / @all / @both / @note in text routes directly.
    - Otherwise falls back to explicit_target, defaulting to 'all' (all three AIs).
    Returns (target, cleaned_text).
    """
    raw = (text or "").strip()
    m = MENTION_RE.match(raw)
    if m:
        target = m.group(1).lower()
        rest = (m.group(2) or "").strip()
        return target, rest or raw
    target = (explicit_target or "all").strip().lower()
    if target not in ("claude", "gemini", "gpt", "all", "both", "note"):
        target = "all"
    return target, raw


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


def strip_missing_prefix(text: str) -> str:
    """Removes uppercase `MISSING:` labels from chat replies while keeping the question itself and code blocks intact."""
    raw = str(text or "")
    if not raw or "MISSING" not in raw:
        return raw
    out_lines: list[str] = []
    in_fence = False
    fence_char = ""
    for line in raw.splitlines(keepends=True):
        stripped = line.lstrip()
        if not in_fence and (stripped.startswith("```") or stripped.startswith("~~~")):
            in_fence = True
            fence_char = stripped[:3]
            out_lines.append(line)
            continue
        if in_fence:
            if stripped.startswith(fence_char):
                in_fence = False
                fence_char = ""
            out_lines.append(line)
            continue
        cleaned = _MISSING_LINE_PREFIX_RE.sub(r"\1", line)
        if cleaned == line:
            cleaned = _MISSING_WRAPPED_BOLD_RE.sub(r"\1\2", cleaned)
        cleaned = _MISSING_INLINE_UPPER_RE.sub("", cleaned)
        out_lines.append(cleaned)
    return "".join(out_lines)


def extract_score(text: str) -> int | None:
    """Extracts a 0–10 review score (prefers explicit `SCORE: X/10`)."""
    m = SCORE_RE.search(text or "") or FALLBACK_SCORE_RE.search(text or "")
    if not m:
        return None
    val = int(m.group(1))
    return val if 0 <= val <= 10 else None


def parse_verdict(text: str) -> str:
    """
    Fail-closed verdict parser.
    Accepts `SAFE TO MERGE` or `NOT SAFE` ONLY if it is the exact last non-empty line.
    Otherwise returns 'MISSING_VERDICT'.
    """
    non_empty = [line.strip() for line in (text or "").splitlines() if line.strip()]
    if not non_empty:
        return "MISSING_VERDICT"
    last_line = non_empty[-1]
    if last_line == "SAFE TO MERGE":
        return "SAFE TO MERGE"
    if last_line == "NOT SAFE":
        return "NOT SAFE"
    return "MISSING_VERDICT"


def is_demo_project(project: dict[str, Any] | None) -> bool:
    """True only for the made-up Lotus Lane Bakery demo project."""
    if not project:
        return False
    return (project.get("name") or "").strip().lower() == "lotus lane bakery"


def evaluate_merge_gate(
    reviews: list[dict[str, Any]],
    *,
    allow_fake_gpt: bool = False,
    review_incomplete: bool = False,
    incomplete_reason: str = "",
    secret_files_changed: list[str] | None = None,
) -> dict[str, Any]:
    """
    Evaluates the N-of-N (2-of-2) merge gate across all enabled checkers.
    - Passes ONLY if EVERY enabled checker ran ok and emitted the exact `SAFE TO MERGE` line.
    - FakeGPT NEVER counts towards SAFE TO MERGE unless `allow_fake_gpt=True` (tests / Lotus Lane Bakery demo).
    - If ANY secrets file was changed, gate stays closed and names the file(s) without showing contents.
    - If ANY changed file was cut or left out of the review snapshot, gate stays closed with 'review incomplete'.
    - Missing verdict line or checker error fails closed.
    """
    secrets_changed = list(secret_files_changed or [])
    if not reviews:
        return {
            "verdict": "NOT SAFE",
            "passed": False,
            "disagreed": False,
            "fake_gpt_blocked": False,
            "review_incomplete": review_incomplete,
            "secret_files_changed": secrets_changed,
            "summary": (
                f"NOT SAFE — secrets file changed ({', '.join(secrets_changed)}); gate stays closed."
                if secrets_changed
                else ("NOT SAFE — review incomplete." if review_incomplete else "No checkers enabled or ran.")
            ),
            "reviews": [],
        }

    evaluated: list[dict[str, Any]] = []
    fake_gpt_blocked = False

    for rev in reviews:
        agent = str(rev.get("agent") or "")
        ok = bool(rev.get("ok"))
        text = str(rev.get("text") or "")
        is_fake = bool(rev.get("is_fake"))
        score = rev.get("score")
        error = str(rev.get("error") or "")

        if is_fake and not allow_fake_gpt:
            fake_gpt_blocked = True
            verdict = "GPT CHECK NOT DONE"
            counts = False
            reason = "GPT check not done (GPT_MODE=fake cannot pass the merge gate on a real project)."
        elif not ok:
            verdict = "ERROR"
            counts = False
            reason = error or f"{agent.upper()} failed to respond."
        else:
            verdict = parse_verdict(text)
            counts = verdict == "SAFE TO MERGE"
            if verdict == "MISSING_VERDICT":
                reason = "Missing exact verdict line (expected `SAFE TO MERGE` or `NOT SAFE`)."
            else:
                reason = text.strip()

        evaluated.append(
            {
                "agent": agent,
                "ok": ok,
                "is_fake": is_fake,
                "verdict": verdict,
                "counts_for_gate": counts,
                "score": score,
                "reason": reason,
                "text": text,
                "error": error,
            }
        )

    all_checkers_passed = all(r["counts_for_gate"] for r in evaluated)
    passed = all_checkers_passed and not review_incomplete and not secrets_changed
    safe_count = sum(1 for r in evaluated if r["verdict"] == "SAFE TO MERGE" and r["counts_for_gate"])
    disagreed = len(evaluated) >= 2 and safe_count > 0 and not all_checkers_passed

    if secrets_changed:
        summary = f"NOT SAFE — secrets file changed ({', '.join(secrets_changed)}); contents never shown and gate stays closed."
    elif review_incomplete:
        detail = f" ({incomplete_reason})" if incomplete_reason else ""
        summary = f"NOT SAFE — review incomplete{detail}."
    elif passed:
        summary = f"SAFE TO MERGE ({len(evaluated)}/{len(evaluated)} checkers agreed)."
    elif fake_gpt_blocked:
        summary = "GPT check not done — gate stays closed until a real GPT check passes."
    elif disagreed:
        summary = "Checkers disagreed — review both reasons side by side before fixing."
    elif any(r["verdict"] == "MISSING_VERDICT" for r in evaluated):
        summary = "NOT SAFE — a checker omitted the exact verdict line (fail-closed)."
    elif any(r["verdict"] == "ERROR" for r in evaluated):
        summary = "NOT SAFE — a checker failed or timed out (fail-closed)."
    else:
        summary = "NOT SAFE — issues flagged by checkers."

    return {
        "verdict": "SAFE TO MERGE" if passed else "NOT SAFE",
        "passed": passed,
        "disagreed": disagreed,
        "fake_gpt_blocked": fake_gpt_blocked,
        "review_incomplete": review_incomplete,
        "secret_files_changed": secrets_changed,
        "summary": summary,
        "reviews": evaluated,
    }


def format_messages(messages: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for m in messages:
        tag = m["sender"].upper()
        if m.get("kind") and m["kind"] != "chat":
            tag = f"{tag} ({m['kind']})"
        lines.append(f"[{tag} #{m['id']}]:\n{m['content']}")
    return "\n\n".join(lines)


def _build_role_rules(
    agent: str,
    phase: str,
    project: dict[str, Any],
    extra_instruction: str = "",
    *,
    quick_chat_no_tools: bool = False,
) -> str:
    missing_rule = (
        "   For anything unknown, output a line starting with: MISSING: <short question for Zilla>\n"
        if phase in WORK_MISSING_PHASES
        else "   If you need a fact from Zilla, just ask plainly in your answer.\n"
    )
    role_rules = (
        f"You are {agent.upper()} working inside SplitDeck with Zilla and the other AIs (Claude, Gemini, GPT).\n"
        f"Project: {project['name']}\n"
        f"Project folder (stay strictly inside this folder): {project['folder']}\n"
        "RULES:\n"
        "1. NEVER invent facts, prices, addresses, opening hours, URLs, or personal details not given by Zilla.\n"
        f"{missing_rule}"
        "2. Never read, print, or touch .env files, passwords, or API keys.\n"
        "3. Keep answers concise, structured, and plain English.\n"
    )
    if quick_chat_no_tools:
        role_rules += QUICK_CHAT_NO_TOOLS_RULE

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
            "Fix ONLY the issues listed in the latest reviews, inside the project folder. Summarize what you fixed.\n"
        )
    if agent == "gemini" and phase in ("build", "fix"):
        role_rules += (
            "Commands are blocked for you here, and one blocked command ends your turn. "
            "Read, create and edit files only with your file tools, and never start a terminal command. "
            "Say which checks were not run.\n"
        )

    if extra_instruction:
        role_rules += f"\nEXTRA CONTEXT:\n{extra_instruction.strip()}\n"
    return role_rules


def _history_messages(all_messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Filters out stopped/incomplete or transient error notices so they are never treated as finished answers."""
    return [m for m in all_messages if m.get("model") != "web-recap" and m.get("kind") not in ("stopped", "speaker_error", "web")]


def build_recap_prompt(
    agent: str,
    phase: str,
    project: dict[str, Any],
    all_messages: list[dict[str, Any]],
    extra_instruction: str = "",
    *,
    max_chars: int = RECAP_MAX_CHARS,
    quick_chat_no_tools: bool = False,
) -> tuple[str, int, int]:
    """
    Builds a fresh-session recap prompt from the database INCLUDING this AI's own earlier answers.
    Keeps newest messages first up to `max_chars` (~12,000 chars) and explicitly notes if older messages were omitted.
    """
    valid = _history_messages(all_messages)
    full_block = format_messages(valid)

    kept_reversed: list[str] = []
    used = 0
    omitted_any = False

    for m in reversed(valid):
        entry = format_messages([m])
        sep = 2 if kept_reversed else 0
        if used + sep + len(entry) <= max_chars:
            kept_reversed.append(entry)
            used += sep + len(entry)
        else:
            if not kept_reversed and max_chars > 60:
                kept_reversed.append(entry[-max_chars:])
            omitted_any = True
            break

    kept = list(reversed(kept_reversed))
    recap_body = "\n\n".join(kept) if kept else "(No prior messages yet.)"
    if omitted_any:
        recap_body = (
            f"(Older messages were omitted to stay within the {max_chars:,}-character recap limit.)\n\n"
            + recap_body
        )

    role_rules = _build_role_rules(
        agent,
        phase,
        project,
        extra_instruction=extra_instruction,
        quick_chat_no_tools=quick_chat_no_tools,
    )
    prompt = (
        f"{role_rules}\n"
        f"===== CONVERSATION RECAP (recent history, newest kept) =====\n"
        f"{recap_body}\n"
        f"===== END RECAP =====\n"
    )
    full_prompt_equivalent = (
        f"{role_rules}\n"
        f"===== FULL HISTORY =====\n"
        f"{full_block}\n"
        f"===== END FULL HISTORY =====\n"
    )
    return prompt, len(prompt), len(full_prompt_equivalent)


def build_delta_prompt(
    agent: str,
    phase: str,
    project: dict[str, Any],
    all_messages: list[dict[str, Any]],
    last_seen_msg_id: int,
    extra_instruction: str = "",
    *,
    quick_chat_no_tools: bool = False,
) -> tuple[str, int, int]:
    """
    Builds a delta-only prompt containing ONLY messages this agent has not seen yet.
    Returns (prompt_text, delta_chars, full_history_chars) so savings are measured honestly.
    """
    valid = _history_messages(all_messages)
    # Chat and work have independent conversations, even for the same AI.
    unseen = [
        m for m in valid if m["id"] > last_seen_msg_id and (
            m["sender"] != agent or (m.get("kind") == "chat") != (phase == "chat")
            or m.get("kind") == "speaker_summary"
        )
    ]
    delta_block = format_messages(unseen) if unseen else "(No new messages since your last turn.)"
    full_block = format_messages(valid)

    role_rules = _build_role_rules(
        agent,
        phase,
        project,
        extra_instruction=extra_instruction,
        quick_chat_no_tools=quick_chat_no_tools,
    )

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
