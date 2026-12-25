from __future__ import annotations

from typing import Any, Callable

from app.db import Database
from app.protocol import DEFAULT_SPEAKER, VALID_AGENTS


def build_speaker_prompt(
    project: dict[str, Any],
    user_question: str,
    replies: list[dict[str, Any]],
) -> str:
    """
    Builds the standalone speaker summary prompt after an @all turn.
    Kept as its own step so a future voice module can read this exact text aloud.
    """
    lines: list[str] = []
    for r in replies:
        agent = str(r.get("agent") or "unknown").upper()
        if r.get("ok"):
            prefix = "[FAKE GPT] " if r.get("is_fake") else ""
            lines.append(f"--- {agent} ({prefix}replied) ---\n{(r.get('text') or '').strip()}")
        else:
            err = (r.get("error") or "no response").strip()
            lines.append(f"--- {agent} (DID NOT ANSWER) ---\nReason: {err}")

    joined = "\n\n".join(lines) if lines else "(No replies recorded.)"
    return (
        f"You are the TEAM SPEAKER ({(project.get('speaker') or DEFAULT_SPEAKER).upper()}) in SplitDeck for project '{project['name']}'.\n"
        "A voice narrator will read your exact reply aloud later, so write clean, short plain English.\n"
        "RULES:\n"
        "1. Summarize briefly in 4 short sections:\n"
        "   - What each one said (explicitly mention any AI that did not answer)\n"
        "   - Where they disagree (report disagreements honestly; never hide or smooth them over)\n"
        "   - What was decided (DO NOT invent a decision; if nothing was decided, write literally: nothing decided yet)\n"
        "   - What you need to do (what is waiting on Zilla)\n"
        "2. You can NEVER approve anything for Zilla; you only report.\n"
        "3. Do NOT invent facts or decisions that are not in the replies below.\n\n"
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
    Runs the speaker summary as an independent, non-fatal step after an @all turn.
    If the speaker fails or times out, the individual AI answers remain intact in the feed.
    """
    speaker = (project.get("speaker") or DEFAULT_SPEAKER).strip().lower()
    if speaker not in VALID_AGENTS:
        speaker = DEFAULT_SPEAKER

    prompt = build_speaker_prompt(project, user_question, replies)
    try:
        res = execute_custom_turn(
            proj=project,
            agent=speaker,
            phase="speaker_summary",
            prompt=prompt,
            allow_edits=False,
            hint_text=user_question,
            advance_cursor=False,
        )
    except Exception as exc:  # pragma: no cover - defensive fallback
        msg = store.add_message(
            project["id"],
            "system",
            f"Speaker summary ({speaker.upper()}) failed: {exc}. Individual AI answers above are still shown.",
            kind="speaker_error",
        )
        return {"ok": False, "speaker": speaker, "message": msg, "error": str(exc)}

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
    }
