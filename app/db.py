from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "splitdeck.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Database:
    """Thin SQLite persistence layer for Trio projects, delta cursors, cards, and usage logs."""

    def __init__(self, path: Path | str = DEFAULT_DB_PATH) -> None:
        self.path = Path(path)
        self.init_schema()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def init_schema(self) -> None:
        with self.connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS projects (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    folder TEXT NOT NULL,
                    extra_folders TEXT NOT NULL DEFAULT '[]',
                    brief TEXT NOT NULL,
                    stage TEXT NOT NULL DEFAULT 'idle',
                    active_agent TEXT NOT NULL DEFAULT '',
                    active_model TEXT NOT NULL DEFAULT '',
                    last_review_score INTEGER,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    sender TEXT NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'chat',
                    model TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS agent_state (
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    agent TEXT NOT NULL,
                    last_seen_msg_id INTEGER NOT NULL DEFAULT 0,
                    cli_session_id TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY (project_id, agent)
                );

                CREATE TABLE IF NOT EXISTS turns (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    agent TEXT NOT NULL,
                    model TEXT NOT NULL,
                    phase TEXT NOT NULL,
                    delta_chars INTEGER NOT NULL DEFAULT 0,
                    full_chars INTEGER NOT NULL DEFAULT 0,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    ok INTEGER NOT NULL DEFAULT 1,
                    error TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS missing_cards (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    raised_by TEXT NOT NULL,
                    question TEXT NOT NULL,
                    answer TEXT NOT NULL DEFAULT '',
                    resolved INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS approvals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    kind TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    target_path TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'pending',
                    created_at TEXT NOT NULL
                );
                """
            )

    # --- Projects ---
    def create_project(
        self,
        name: str,
        folder: str,
        extra_folders: list[str],
        brief: str,
    ) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO projects (name, folder, extra_folders, brief, stage, created_at)
                VALUES (?, ?, ?, ?, 'ready', ?)
                """,
                (name.strip(), folder.strip(), json.dumps(extra_folders), brief.strip(), now),
            )
            pid = int(cur.lastrowid)
            for agent in ("claude", "gemini"):
                conn.execute(
                    "INSERT INTO agent_state (project_id, agent, last_seen_msg_id, cli_session_id) VALUES (?, ?, 0, '')",
                    (pid, agent),
                )
            conn.execute(
                """
                INSERT INTO messages (project_id, sender, kind, model, content, created_at)
                VALUES (?, 'zilla', 'brief', '', ?, ?)
                """,
                (pid, brief.strip(), now),
            )
        return self.get_project(pid)

    def list_projects(self) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute("SELECT * FROM projects ORDER BY id DESC").fetchall()
        return [self._row_to_project(r) for r in rows]

    def get_project(self, project_id: int) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        return self._row_to_project(row) if row else None

    def update_project(self, project_id: int, **fields: Any) -> None:
        if not fields:
            return
        allowed = {"stage", "active_agent", "active_model", "last_review_score", "extra_folders"}
        cols = [k for k in fields if k in allowed]
        if not cols:
            return
        vals = [
            json.dumps(fields[k]) if k == "extra_folders" and isinstance(fields[k], list) else fields[k]
            for k in cols
        ]
        sql = "UPDATE projects SET " + ", ".join(f"{c} = ?" for c in cols) + " WHERE id = ?"
        with self.connect() as conn:
            conn.execute(sql, (*vals, project_id))

    @staticmethod
    def _row_to_project(row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d["extra_folders"] = json.loads(d["extra_folders"] or "[]")
        return d

    # --- Messages & Delta Cursors ---
    def add_message(
        self,
        project_id: int,
        sender: str,
        content: str,
        kind: str = "chat",
        model: str = "",
    ) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO messages (project_id, sender, kind, model, content, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (project_id, sender, kind, model, content, now),
            )
            mid = int(cur.lastrowid)
            row = conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
        return dict(row)

    def get_messages(self, project_id: int, after_id: int = 0) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM messages WHERE project_id = ? AND id > ? ORDER BY id ASC",
                (project_id, after_id),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_agent_state(self, project_id: int, agent: str) -> dict[str, Any]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM agent_state WHERE project_id = ? AND agent = ?",
                (project_id, agent),
            ).fetchone()
        if not row:
            return {"project_id": project_id, "agent": agent, "last_seen_msg_id": 0, "cli_session_id": ""}
        return dict(row)

    def set_agent_state(
        self,
        project_id: int,
        agent: str,
        last_seen_msg_id: int | None = None,
        cli_session_id: str | None = None,
    ) -> None:
        current = self.get_agent_state(project_id, agent)
        new_seen = current["last_seen_msg_id"] if last_seen_msg_id is None else last_seen_msg_id
        new_sess = current["cli_session_id"] if cli_session_id is None else cli_session_id
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO agent_state (project_id, agent, last_seen_msg_id, cli_session_id)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(project_id, agent) DO UPDATE SET
                    last_seen_msg_id = excluded.last_seen_msg_id,
                    cli_session_id = excluded.cli_session_id
                """,
                (project_id, agent, new_seen, new_sess),
            )

    # --- Turns & Usage Stats ---
    def log_turn(
        self,
        project_id: int,
        agent: str,
        model: str,
        phase: str,
        delta_chars: int,
        full_chars: int,
        input_tokens: int = 0,
        cache_read_tokens: int = 0,
        output_tokens: int = 0,
        duration_ms: int = 0,
        ok: bool = True,
        error: str = "",
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO turns (
                    project_id, agent, model, phase, delta_chars, full_chars,
                    input_tokens, cache_read_tokens, output_tokens, duration_ms, ok, error, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    agent,
                    model,
                    phase,
                    delta_chars,
                    full_chars,
                    input_tokens,
                    cache_read_tokens,
                    output_tokens,
                    duration_ms,
                    1 if ok else 0,
                    error,
                    utc_now(),
                ),
            )

    def get_stats(self, project_id: int) -> dict[str, Any]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM turns WHERE project_id = ? ORDER BY id ASC", (project_id,)
            ).fetchall()
        turns = [dict(r) for r in rows]
        delta_chars = sum(t["delta_chars"] for t in turns)
        full_chars = sum(t["full_chars"] for t in turns)
        savings_pct = round((1 - delta_chars / full_chars) * 100, 1) if full_chars > 0 else 0.0

        by_agent: dict[str, dict[str, Any]] = {}
        model_counts: dict[str, int] = {}
        for t in turns:
            m = t["model"] or t["agent"]
            model_counts[m] = model_counts.get(m, 0) + 1
            ag = by_agent.setdefault(
                t["agent"],
                {"turns": 0, "input_tokens": 0, "cache_read_tokens": 0, "output_tokens": 0},
            )
            ag["turns"] += 1
            ag["input_tokens"] += t["input_tokens"]
            ag["cache_read_tokens"] += t["cache_read_tokens"]
            ag["output_tokens"] += t["output_tokens"]

        for ag in by_agent.values():
            total_in = ag["input_tokens"] + ag["cache_read_tokens"]
            ag["cache_hit_pct"] = round((ag["cache_read_tokens"] / total_in) * 100, 1) if total_in > 0 else None

        return {
            "total_turns": len(turns),
            "delta_chars": delta_chars,
            "full_chars": full_chars,
            "context_savings_pct": savings_pct,
            "model_counts": model_counts,
            "by_agent": by_agent,
            "recent_turns": turns[-10:],
        }

    # --- MISSING Cards ---
    def add_missing_card(self, project_id: int, raised_by: str, question: str) -> dict[str, Any] | None:
        q = question.strip()
        if not q:
            return None
        with self.connect() as conn:
            existing = conn.execute(
                "SELECT * FROM missing_cards WHERE project_id = ? AND lower(question) = lower(?)",
                (project_id, q),
            ).fetchone()
            if existing:
                return dict(existing)
            cur = conn.execute(
                """
                INSERT INTO missing_cards (project_id, raised_by, question, created_at)
                VALUES (?, ?, ?, ?)
                """,
                (project_id, raised_by, q, utc_now()),
            )
            row = conn.execute("SELECT * FROM missing_cards WHERE id = ?", (cur.lastrowid,)).fetchone()
        return dict(row)

    def list_missing_cards(self, project_id: int) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM missing_cards WHERE project_id = ? ORDER BY resolved ASC, id ASC",
                (project_id,),
            ).fetchall()
        return [dict(r) for r in rows]

    def resolve_missing_card(self, card_id: int, answer: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            conn.execute(
                "UPDATE missing_cards SET answer = ?, resolved = 1 WHERE id = ?",
                (answer.strip(), card_id),
            )
            row = conn.execute("SELECT * FROM missing_cards WHERE id = ?", (card_id,)).fetchone()
        return dict(row) if row else None

    # --- Approvals (plan gate + folder boundary) ---
    def create_approval(
        self, project_id: int, kind: str, summary: str, target_path: str = ""
    ) -> dict[str, Any]:
        with self.connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO approvals (project_id, kind, summary, target_path, status, created_at)
                VALUES (?, ?, ?, ?, 'pending', ?)
                """,
                (project_id, kind, summary, target_path, utc_now()),
            )
            row = conn.execute("SELECT * FROM approvals WHERE id = ?", (cur.lastrowid,)).fetchone()
        return dict(row)

    def list_approvals(self, project_id: int) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM approvals WHERE project_id = ? ORDER BY id DESC", (project_id,)
            ).fetchall()
        return [dict(r) for r in rows]

    def decide_approval(self, approval_id: int, status: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            conn.execute("UPDATE approvals SET status = ? WHERE id = ?", (status, approval_id))
            row = conn.execute("SELECT * FROM approvals WHERE id = ?", (approval_id,)).fetchone()
        return dict(row) if row else None
