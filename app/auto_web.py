"""The AI decides by itself when a question needs the web. SplitDeck does the search, never the chat."""
import re

from app.protocol import contains_secret_material

SIGN = "NEED WEB:"
AUTO_WEB_NOTE = (
    "\n\nWeb search: SplitDeck can search the live web for you. This replaces the web part of rule 4. "
    "If a good answer to the last question needs current facts or facts you are not sure of (news, prices, versions, dates, "
    "opening hours, weather, laws, products, companies, a link), or Zilla asks you to look something up, do not guess and do not "
    "say that you have no web access. Then your whole answer is one line:\n"
    f"{SIGN} <one search question in plain words that is clear without this chat, no private details>\n"
    "For everything else (ideas, writing, code, talk, things you know well) just answer and do not mention this."
)
# The same AI may know the sign from an earlier question. Here it must not use it.
NO_WEB_NOTE = f"\n\nNo web search is possible for this question. Do not answer with {SIGN} If you would need the web, say so in one sentence."
NO_WEB_ANSWER = "I would have to search the web for that. Please ask me again in the normal chat, without a file."
ASKED = re.compile(rf"(?m)^[ \t>*_`#-]*{SIGN}[ \t*_`]*(\S.*)$", re.I)
# Plain cases go straight to the search. That saves the first round.
DIRECT = re.compile(r"\b(?:search|look\s*(?:it\s*)?up|google|check)\b.{0,60}\b(?:web|internet|online)\b|\b(?:latest|today'?s|current)\b.{0,30}\b(?:news|weather|price|version|exchange rate)\b", re.I | re.S)
NEEDS_CHAT = re.compile(r"\b(?:it|its|that|this|these|those|them|they|he|she|him|her|there|above|my|mine|our|again|same)\b", re.I)


def wanted_search(text: str) -> str:
    """The search question of the AI, or "" when it simply answered."""
    match = ASKED.search(text or "")
    return match[1].strip(" *_`<>\"")[:300] if match else ""


def search_first(question: str) -> bool:
    return bool(DIRECT.search(question)) and not NEEDS_CHAT.search(question) and len(question) <= 300


def search_question(asked: str, own_words: str, messages: list[dict]) -> str:
    """The AI may have seen my files in this chat. Then only my own words go to the web, never words the AI wrote."""
    files_seen = any(m.get("files") or m.get("model") == "web-files" or
                     (m["kind"] == "notice" and m["content"].startswith("Shared with")) for m in messages)
    return own_words if files_seen or contains_secret_material(asked) else asked


def hold_back(on_delta):
    """Shows nothing until it is clear that this is an answer and not the search sign."""
    if on_delta is None:
        return None
    state = {"text": "", "open": False}

    def show(chunk):
        if state["open"]:
            return on_delta(chunk)
        state["text"] += chunk
        start = state["text"].lstrip(" \t\r\n>*_`#-").upper()
        if not (SIGN.startswith(start[:len(SIGN)]) or start.startswith(SIGN)):
            state["open"] = True
            on_delta(state["text"])
    return show
