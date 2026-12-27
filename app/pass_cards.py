"""Only plain chat can propose work. A suggestion is data, never an action."""
import json
import re
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from typing import Literal

from app.jobs import current_job
from app.protocol import VALID_AGENTS, contains_secret_material

START = "[[JOB]]"
END = "[[/JOB]]"
GIVE = re.compile(r"\bgive (?:this|it|this job) to (gpt|claude|gemini)\b", re.I)
SPLIT = re.compile(r"\bsplit (?:it|this|the job)\b", re.I)
NOTE = """
When asked to pass work on, or if another AI should take a specific next job, end your answer with exactly one private block:
[[JOB]]{"to":"gpt","title":"Short title","text":"Complete stand-alone task","strength":"medium"}[[/JOB]]
Choose claude, gemini or gpt, never yourself. Strength: low, medium or high. For "split it" use an array of up to three distinct jobs in ONE block, one per AI including yourself. No secrets. Never claim a job has started. Otherwise omit the block.
"""


class Draft(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    to: Literal["claude", "gemini", "gpt"]
    title: str = Field(min_length=1, max_length=100)
    text: str = Field(min_length=1, max_length=8000)
    strength: Literal["low", "medium", "high"] = "medium"

    @field_validator("text", "title")
    @classmethod
    def safe(cls, value):
        if (contains_secret_material(value) or START in value or END in value or
                re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", value)):
            raise ValueError("Invalid job text")
        return value


def visible_stream(send):
    """Keep partial marker prefixes across chunks, including one-character speech deltas."""
    if send is None:
        return None
    pending = ""
    hidden = False

    def emit(chunk):
        nonlocal pending, hidden
        if hidden:
            return
        text, marker, _ = (pending + chunk).partition(START)
        hidden = bool(marker)
        pending = ""
        if not hidden:
            for n in range(min(len(text), len(START) - 1), 0, -1):
                if text.endswith(START[:n]):
                    pending, text = text[-n:], text[:-n]
                    break
        if text:
            send(text)
    return emit


def parse(answer, source, question, trusted):
    clean, marker, tail = answer.partition(START)
    visible = clean.rstrip() if marker else clean
    if not trusted:
        return visible, []
    split = bool(SPLIT.search(question))
    give = GIVE.search(question)
    try:
        if marker:
            raw, end, rest = tail.partition(END)
            if (not end or rest.strip() or len(raw) > 30000 or START in raw
                    or clean.count(chr(96) * 3) % 2 or clean.count("~~~") % 2
                    or clean.rsplit("\n", 1)[-1].strip()):
                return visible, []
            data = json.loads(raw)
            rows = data if split and isinstance(data, list) else [data]
            if not 1 <= len(rows) <= 3:
                return visible, []
            cards = [Draft.model_validate(row) for row in rows]
        elif give:
            cards = [Draft(to=give[1].lower(), title="Next step", text=visible[:8000])]
        elif split:
            cards = split_goal(question)
        else:
            return visible, []
        if len({c.to for c in cards}) != len(cards):
            return visible, []
        if not split and (cards[0].to == source or give and cards[0].to != give[1].lower()):
            return visible, []
        return visible, cards
    except (ValidationError, ValueError, RecursionError):
        return visible, []


def split_goal(goal):
    return [Draft(to=agent, title=task, text=f"{task} for this goal:\n{goal[:7600]}")
            for agent, task in zip(("claude", "gpt", "gemini"),
                                   ("Plan the work", "Draft a solution", "List risks and tests"))]


class JobCards:
    def __init__(self, store):
        self.store = store
        with store.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS pass_cards(
                id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                message INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                source TEXT, receiver TEXT, title TEXT, text TEXT, strength TEXT,
                batch TEXT, kind TEXT, status TEXT DEFAULT 'open', result INTEGER,
                hops INTEGER DEFAULT 0, error TEXT DEFAULT '')""")
            db.execute("CREATE TABLE IF NOT EXISTS plain_answers(id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE)")
            db.execute("CREATE INDEX IF NOT EXISTS card_project ON pass_cards(project,message)")
            db.execute("UPDATE pass_cards SET status='open' WHERE status='waiting'")
            db.execute("UPDATE pass_cards SET status='stopped' WHERE status='running'")

    def insert(self, message, drafts, kind="give", hops=0):
        batch = uuid4().hex if kind == "split" else None
        with self.store.connect() as db:
            return [db.execute("""INSERT INTO pass_cards
                (project,message,source,receiver,title,text,strength,batch,kind,hops)
                VALUES (?,?,?,?,?,?,?,?,?,?)""",
                (message["project_id"], message["id"], message["sender"], d.to,
                 d.title, d.text, d.strength, batch, kind, hops)).lastrowid for d in drafts]

    def answer(self, question, trusted, pid, agent, content, **kwargs):
        job = current_job.get()
        visible, drafts = parse(content, agent, question, trusted and len(job.agents) == 1)
        msg = self.store.add_message(pid, agent, visible or "Job suggestion.", **kwargs)
        if trusted:
            with self.store.connect() as db:
                db.execute("INSERT INTO plain_answers VALUES(?)", (msg["id"],))
        if drafts:
            self.insert(msg, drafts, "split" if SPLIT.search(question) else "give")
        return msg

    def list(self, pid):
        with self.store.connect() as db:
            return [dict(row) for row in db.execute(
                "SELECT * FROM pass_cards WHERE project=? AND status!='dismissed' ORDER BY id", (pid,))]

    def message(self, pid, mid):
        msg = self.store.get_message_by_id(pid, mid)
        if not msg or msg["sender"] not in VALID_AGENTS:
            raise HTTPException(404, "Answer not found.")
        return msg
