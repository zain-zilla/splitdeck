from __future__ import annotations

import re
from typing import Any, Callable

from app.db import Database
from app.protocol import DEFAULT_SPEAKER, VALID_AGENTS
from app.usage import is_claude_limit_exhausted, is_rate_limit_error, chat_failure

CLAUDE_LIMIT_FALLBACK_PREFIX = "Claude's limit is out — Gemini summarised instead.\n\n"


_NOT_SAFE = re.compile(r"\bNOT\s+SAFE\b")


_CAUTION = re.compile(r"\b(?:emergency (?:help|care|services|treatment)|urgent (?:care|help|medical attention)|(?:seek|get) medical (?:help|care|attention|advice)|(?:go|get|head|rush) to (?:the |a |an )?(?:er|a&e|emergency room|hospital)|(?:call|see|visit|contact|ask) (?:a |your |the )?(?:doctor|physician|gp|pharmacist|dentist|vet|nurse)|call (?:911|112|999)|(?:stop|do not|don['’]t|never) (?:taking|take) (?:the |this |that |your |any )?(?:pills?|meds?|medications?|medicines?|tablets?|capsules?|drugs?|supplements?)|(?:do not|don['’]t|never) (?:eat|drink|swallow|ingest)|danger(?:ous)?|live wires?|electric shock|(?:los(?:e|ing|s)|lost|erase|delete|wipe|destroy)\b[^.!?\n]{0,55}\b(?:money|funds|savings|data|files?|folder)|(?:money|data|file) loss)\b", re.I)


def warnings_in(*texts: str) -> tuple[str, ...]:
    lines = {}
    for text in texts:
        for line in re.split(r"(?<=[.!?])\s+|\n+", text):
            line = line.strip()
            if line.startswith("#") or line.rstrip("* ").endswith(":"):
                continue
            if _CAUTION.search(line) or (_NOT_SAFE.search(line) and line.strip(".!") != "NOT SAFE"):
                lines.setdefault(line, None)
    return tuple(lines)


def needs_warning(*answers: str) -> bool:
    """True only when one of the given round/answer texts carries the uppercase NOT SAFE verdict."""
    return any(_NOT_SAFE.search(text or "") for text in answers)


def needs_gate_warning(project: dict[str, Any]) -> bool:
    """True only when the project's newest merge gate verdict is uppercase NOT SAFE."""
    gate = project.get("last_gate") or {}
    return bool(_NOT_SAFE.search(str(gate.get("verdict") or "")))


def preserve_warning(text: str, required: bool, warnings: tuple[str, ...] = ()) -> str:
    missing = [line for line in warnings if line not in text]
    if missing:
        text = " ".join(missing) + "\n\n" + text
    if required and not _NOT_SAFE.search(text):
        return "NOT SAFE. " + text
    return text


def build_speaker_prompt(
    project: dict[str, Any],
    user_question: str,
    replies: list[dict[str, Any]],
    *,
    speaker_name: str | None = None,
) -> str:
    """
    Builds the standalone speaker summary prompt after an @all turn.
    Kept as its own step so a future voice module can read this exact text aloud.
    """
    effective = (speaker_name or project.get("speaker") or DEFAULT_SPEAKER).strip().upper()
    lines: list[str] = []
    for r in replies:
        agent = str(r.get("agent") or "unknown").upper()
        if r.get("ok"):
            prefix = "[FAKE GPT] " if r.get("is_fake") else ""
            lines.append(f"--- {agent} ({prefix}replied) ---\n{(r.get('text') or '').strip()}")
        else:
            err = chat_failure(agent.lower(), r.get("error") or "")
            lines.append(f"--- {agent} (DID NOT ANSWER) ---\nReason: {err}")

    joined = "\n\n".join(lines) if lines else "(No replies recorded.)"
    return (
        f"You are the TEAM SPEAKER ({effective}) in SplitDeck for project '{project['name']}'.\n"
        "A voice narrator will read your exact reply aloud later, so write clean, short plain English.\n"
        "Speak as one team in one short talk of at most 90 words. No headings, no lists.\n"
        "Start with 'We' and say where we stand. Say 'We decided' only if everyone who answered "
        "really agrees or Zilla explicitly decided. Otherwise say \"We don't agree yet\" and give "
        "each side in one sentence. Name any AI that did not answer in the first two sentences.\n"
        "Name who will do what only for jobs explicitly assigned in the answers. Omit unassigned jobs. "
        "Describe confidence, uncertainty or worry only if expressed, naming whose view it is.\n"
        "End with the one action Zilla needs to take. If none, end with \"You don't need to do anything.\"\n"
        "Never approve anything for Zilla. Do NOT invent facts, decisions, feelings or tasks. "
        "Put the most important warning, if any, in the second sentence. "
        "Preserve NOT SAFE, warnings, numbers and costs. Identify FAKE GPT as simulated; "
        "never treat it as independent confirmation.\n\n"
        f"ZILLA ASKED:\n{user_question.strip()}\n\n"
        f"TEAM REPLIES:\n{joined}\n"
    )


def run_speaker_summary(
    store: Database,
    execute_custom_turn: Callable[..., dict[str, Any]],
    project: dict[str, Any],
    user_question: str,
    replies: list[dict[str, Any]],
) -> dict[str, Any]:
    """
    Runs the speaker summary in its own clean isolated conversation (never reusing the chat session).
    If the speaker is Claude and Claude's limit is out (either known from the last rate_limit_event
    or returned as a rate-limit error), automatically falls back to Gemini and says so clearly.
    If the speaker fails or times out, the individual AI answers remain intact in the feed.
    """
    configured_speaker = (project.get("speaker") or DEFAULT_SPEAKER).strip().lower()
    if configured_speaker not in VALID_AGENTS:
        configured_speaker = DEFAULT_SPEAKER

    speaker = configured_speaker
    fallback_prefix = ""
    if speaker == "claude" and is_claude_limit_exhausted(store.get_provider_limit("claude")):
        speaker = "gemini"
        fallback_prefix = CLAUDE_LIMIT_FALLBACK_PREFIX

    def _invoke_speaker(agent_name: str, prefix: str) -> dict[str, Any]:
        prompt = build_speaker_prompt(project, user_question, replies, speaker_name=agent_name)
        return execute_custom_turn(
            proj=project,
            agent=agent_name,
            phase="speaker_summary",
            prompt=prompt,
            allow_edits=False,
            hint_text=user_question,
            advance_cursor=False,
            content_prefix=prefix,
            warnings=warnings_in(*(r.get("text", "") for r in replies if r.get("ok"))),
            require_warning=needs_warning(*(r.get("text", "") for r in replies if r.get("ok"))),
        )

    try:
        res = _invoke_speaker(speaker, fallback_prefix)
    except Exception as exc:  # pragma: no cover - defensive fallback
        res = {"ok": False, "error": str(exc)}

    # Runtime rate-limit fallback: if Claude failed due to rate/credit limits, retry cleanly with Gemini.
    if not res.get("ok") and speaker == "claude" and is_rate_limit_error(str(res.get("error") or "")):
        speaker = "gemini"
        fallback_prefix = CLAUDE_LIMIT_FALLBACK_PREFIX
        try:
            res = _invoke_speaker(speaker, fallback_prefix)
        except Exception as exc:  # pragma: no cover - defensive fallback
            res = {"ok": False, "error": str(exc)}

    if not res.get("ok"):
        err = res.get("error") or "speaker did not respond"
        msg = store.add_message(
            project["id"],
            "system",
            f"Speaker summary ({speaker.upper()}) failed: {err}. Individual AI answers above are still shown.",
            kind="speaker_error",
        )
        return {"ok": False, "speaker": speaker, "message": msg, "error": err}

    return {
        "ok": True,
        "speaker": speaker,
        "message": res["message"],
        "text": res["message"]["content"],
        "is_fake": bool(res.get("is_fake")),
        "fell_back_from_claude": bool(fallback_prefix),
    }
