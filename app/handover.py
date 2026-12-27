"""Local handover summaries. Never ask a model or fetch quota to make an offer."""
import re
import time

from fastapi import HTTPException
from pydantic import ValidationError

from app.pass_cards import Draft
from app.protocol import VALID_AGENTS

TEST = re.compile(r"(?im)^.*\b(?:tests?|pytest|passed|failed|passing|failures?)\b.*$")
OPEN = re.compile(r"(?im)^(?:[-*# ]*)?(?:open|remaining|next|todo|blocked|pending)\b.*$")


def offer(providers, source, now):
    limits = {}
    for agent in VALID_AGENTS:
        limits[agent] = {w["label"]: w for w in providers.get(agent, {}).get("windows", [])
                         if w.get("label") in ("5-hour", "weekly") and w.get("status") == "ok"
                         and type(w.get("percent_left")) in (int, float) and 0 <= w["percent_left"] <= 100
                         and (not w.get("reset_epoch") or w["reset_epoch"] > now)}
    low = min(limits[source].values(), key=lambda w: w["percent_left"], default=None)
    if not low or low["percent_left"] >= 15:
        return None
    reset = low.get("reset_epoch")
    if reset and reset - now < 1800:
        return {"left": low["percent_left"], "reset": reset}
    # Prefer the strongest bottleneck. Break ties with the other window.
    scores = {a: sorted(w["percent_left"] for w in windows.values())
              for a, windows in limits.items() if a != source and len(windows) == 2}
    best = max(scores, key=scores.get, default=None)
    if best is None or scores[best][0] < 15:
        return None
    return {"left": low["percent_left"], "to": best}


def summary(store, side, pid, msg):
    question = store.get_message_by_id(pid, msg["question_id"]) if msg.get("question_id") else None
    history = [m for m in store.get_messages(pid) if m["id"] <= msg["id"]]
    if not question:
        question = next((m for m in reversed(history) if m["sender"] == "zilla"), None)
    tests = next((line for m in reversed(history) if m["sender"] == msg["sender"]
                  for line in reversed(TEST.findall(m["content"]))), "No test result recorded.")
    pending = [c["question"] for c in store.list_missing_cards(pid) if not c["resolved"]]
    pending += [a["summary"] for a in store.list_approvals(pid) if a["status"] == "pending"]
    pending.extend(OPEN.findall(msg["content"]))
    changed = list(dict.fromkeys(c["name"] for c in side.entries(pid)))
    return "\n\n".join([
        "My question\n" + (question["content"][:2400] if question else "Not recorded."),
        "Last answer\n" + msg["content"][:1500],
        "Changed files\n" + (", ".join(changed)[:1200] or "None recorded."),
        "Last test result\n" + tests[:450],
        "Still open\n" + ("\n".join(pending)[:1800] or "No open items recorded."),
    ])


def register_relay(app, dispatch, side, providers):
    cards = dispatch.cards
    store = cards.store
    base = "/api/projects/{pid}/handover"

    def options(pid):
        offers = {}
        with store.connect() as db:
            for agent in VALID_AGENTS:
                choice = offer(providers, agent, time.time())
                if not choice:
                    continue
                msg = db.execute("""SELECT id,kind FROM messages WHERE project_id=? AND sender=?
                                  ORDER BY id DESC LIMIT 1""", (pid, agent)).fetchone()
                if not msg:
                    continue
                mid = msg["id"]
                parent = db.execute("SELECT hops FROM pass_cards WHERE result=?", (mid,)).fetchone()
                if not parent and msg["kind"] not in ("plan", "build", "fix", "review_build", "review_plan"):
                    if not db.execute("SELECT 1 FROM plain_answers WHERE id=?", (mid,)).fetchone():
                        continue
                hops = parent["hops"] if parent else 0
                if hops >= 2 or db.execute(
                        "SELECT 1 FROM pass_cards WHERE message=? AND kind='relay'", (mid,)).fetchone():
                    continue
                offers[agent] = {**choice, "message": mid, "hops": hops}
        return offers

    @app.get(base)
    def hints(pid: int):
        return options(pid)

    @app.post(base + "/{mid}")
    def prepare(pid: int, mid: int):
        with dispatch.lock:
            msg = cards.message(pid, mid)
            choice = options(pid).get(msg["sender"])
            if not choice or choice["message"] != mid or "to" not in choice:
                raise HTTPException(409, "The handover offer has changed.")
            try:
                draft = Draft(to=choice["to"], title="Continue the job", text=summary(store, side, pid, msg))
            except ValidationError:
                raise HTTPException(400, "Use Give to and enter safe job text.") from None
            return cards.insert(msg, [draft], "relay", choice["hops"] + 1)
