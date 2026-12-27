from __future__ import annotations

import json
import re
import shutil
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from app.jobs import current_job
from app.protocol import (
    DEFAULT_CHAT_TARGET,
    DEFAULT_SPEAKER,
    DEFAULT_V02_ROLES,
    LEGACY_DEFAULT_SPEAKER,
    LEGACY_V01_ROLES,
    VALID_AGENTS,
    VALID_CHECKER_VALUES,
    check_role_warnings,
)

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "splitdeck.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _message(row):
    """Separate the file request before display, summary, or speech, including saved turns."""
    msg = dict(row)
    msg["auto_info"] = json.loads(msg.get("auto_info") or "null")
    msg["files"] = json.loads(msg.get("files") or "[]")
    if msg["kind"] in ("chat", "web") and msg["sender"] in VALID_AGENTS:
        marker = re.compile(r"(?m)^[ \t]*NEED FILE:[ \t]*([^\r\n]+)(?:\r?\n|$)")
        request = marker.search(msg["content"])
        if request:
            msg["_file_request"] = request[1].strip()
            msg["content"] = marker.sub("", msg["content"]).strip()
    return msg


class Database:
    """Thin SQLite persistence layer for SplitDeck projects, delta cursors, roles, cards, and usage logs."""

    def __init__(self, path: Path | str = DEFAULT_DB_PATH) -> None:
        self.path = Path(path)
        self.last_backup_path: Path | None = None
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

    def _create_dated_backup(self) -> Path:
        date_tag = datetime.now().strftime("%Y-%m-%d")
        base = self.path.parent / f"{self.path.name}.bak-{date_tag}"
        target = base
        if target.exists():
            time_tag = datetime.now().strftime("%H%M%S")
            target = self.path.parent / f"{self.path.name}.bak-{date_tag}-{time_tag}"
            counter = 1
            while target.exists():
                target = self.path.parent / f"{self.path.name}.bak-{date_tag}-{time_tag}-{counter}"
                counter += 1
        shutil.copy2(self.path, target)
        self.last_backup_path = target
        return target

    def _needs_v02_migration(self) -> bool:
        if not self.path.exists() or self.path.stat().st_size == 0:
            return False
        conn = sqlite3.connect(self.path)
        try:
            tbl = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='projects'"
            ).fetchone()
            if not tbl:
                return False
            cols = {row[1] for row in conn.execute("PRAGMA table_info(projects)").fetchall()}
            required_cols = {
                "role_planner",
                "role_builder",
                "role_checker_1",
                "role_checker_2",
                "speaker",
                "last_gate_json",
                "baseline_manifest_json",
                "last_chat_target",
                "auto_summary",
                "strength_mode", "model_prefs_json",
            }
            if not required_cols.issubset(cols):
                return True
            msg_cols = {row[1] for row in conn.execute("PRAGMA table_info(messages)").fetchall()}
            if not {"first_word_ms", "total_ms", "strength", "used_auto", "auto_info", "question_id", "audience", "job_title", "files"}.issubset(msg_cols):
                return True
            turn_cols = {row[1] for row in conn.execute("PRAGMA table_info(turns)").fetchall()}
            if "strength" not in turn_cols:
                return True
            ag_cols = {row[1] for row in conn.execute("PRAGMA table_info(agent_state)").fetchall()}
            if not {"chat_last_seen_msg_id", "chat_session_id"}.issubset(ag_cols):
                return True
            missing_gpt = conn.execute(
                """
                SELECT COUNT(*) FROM projects p
                WHERE NOT EXISTS (
                    SELECT 1 FROM agent_state a WHERE a.project_id = p.id AND a.agent = 'gpt'
                )
                """
            ).fetchone()[0]
            return int(missing_gpt) > 0
        finally:
            conn.close()

    def init_schema(self) -> None:
        needs_mig = self._needs_v02_migration()
        if needs_mig:
            self._create_dated_backup()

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
                    role_planner TEXT NOT NULL DEFAULT 'claude',
                    role_builder TEXT NOT NULL DEFAULT 'gemini',
                    role_checker_1 TEXT NOT NULL DEFAULT 'claude',
                    role_checker_2 TEXT NOT NULL DEFAULT 'gpt',
                    speaker TEXT NOT NULL DEFAULT 'claude',
                    last_gate_json TEXT NOT NULL DEFAULT '',
                    baseline_manifest_json TEXT NOT NULL DEFAULT '',
                    last_chat_target TEXT NOT NULL DEFAULT 'gpt',
                    auto_summary INTEGER NOT NULL DEFAULT 1,
                    model_prefs_json TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    sender TEXT NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'chat',
                    model TEXT NOT NULL DEFAULT '',
                    strength TEXT NOT NULL DEFAULT '',
                    used_auto INTEGER,
                    content TEXT NOT NULL,
                    first_word_ms INTEGER,
                    total_ms INTEGER,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS agent_state (
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    agent TEXT NOT NULL,
                    last_seen_msg_id INTEGER NOT NULL DEFAULT 0,
                    cli_session_id TEXT NOT NULL DEFAULT '',
                    chat_last_seen_msg_id INTEGER NOT NULL DEFAULT 0,
                    chat_session_id TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY (project_id, agent)
                );

                CREATE TABLE IF NOT EXISTS turns (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    agent TEXT NOT NULL,
                    model TEXT NOT NULL,
                    strength TEXT NOT NULL DEFAULT '',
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

                CREATE TABLE IF NOT EXISTS provider_limits (
                    provider TEXT PRIMARY KEY,
                    payload_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS voice_usage (
                    month TEXT PRIMARY KEY,
                    chars_sent INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS app_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS coach_notes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    message_id INTEGER NOT NULL,
                    style TEXT NOT NULL,
                    level TEXT NOT NULL,
                    content TEXT NOT NULL,
                    speaker TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    UNIQUE(message_id, style, level)
                );
                """
            )

            # Idempotent migrations: existing projects keep their existing roles and speaker!
            cols = {row[1] for row in conn.execute("PRAGMA table_info(projects)").fetchall()}
            legacy_additions = [
                ("role_planner", f"TEXT NOT NULL DEFAULT '{LEGACY_V01_ROLES['planner']}'"),
                ("role_builder", f"TEXT NOT NULL DEFAULT '{LEGACY_V01_ROLES['builder']}'"),
                ("role_checker_1", f"TEXT NOT NULL DEFAULT '{LEGACY_V01_ROLES['checker_1']}'"),
                ("role_checker_2", f"TEXT NOT NULL DEFAULT '{LEGACY_V01_ROLES['checker_2']}'"),
                ("speaker", f"TEXT NOT NULL DEFAULT '{LEGACY_DEFAULT_SPEAKER}'"),
                ("last_gate_json", "TEXT NOT NULL DEFAULT ''"),
                ("baseline_manifest_json", "TEXT NOT NULL DEFAULT ''"),
                ("last_chat_target", f"TEXT NOT NULL DEFAULT '{DEFAULT_CHAT_TARGET}'"),
                ("auto_summary", "INTEGER NOT NULL DEFAULT 1"),
                ("strength_mode", "TEXT NOT NULL DEFAULT 'balanced'"),
                ("model_prefs_json", "TEXT NOT NULL DEFAULT '{}'"),
            ]
            for col_name, col_def in legacy_additions:
                if col_name not in cols:
                    conn.execute(f"ALTER TABLE projects ADD COLUMN {col_name} {col_def}")

            msg_cols = {row[1] for row in conn.execute("PRAGMA table_info(messages)").fetchall()}
            for col_name, col_def in (
                ("first_word_ms", "INTEGER"),
                ("total_ms", "INTEGER"),
                ("strength", "TEXT NOT NULL DEFAULT ''"),
                ("used_auto", "INTEGER"),
                ("auto_info", "TEXT"),
                ("question_id", "INTEGER"),
                ("audience", "TEXT NOT NULL DEFAULT ''"),
                ("job_title", "TEXT NOT NULL DEFAULT ''"),
                ("files", "TEXT NOT NULL DEFAULT '[]'"),
            ):
                if col_name not in msg_cols:
                    conn.execute(f"ALTER TABLE messages ADD COLUMN {col_name} {col_def}")

            turn_cols = {row[1] for row in conn.execute("PRAGMA table_info(turns)").fetchall()}
            if "strength" not in turn_cols:
                conn.execute("ALTER TABLE turns ADD COLUMN strength TEXT NOT NULL DEFAULT ''")

            ag_cols = {row[1] for row in conn.execute("PRAGMA table_info(agent_state)").fetchall()}
            for col_name, col_def in (
                ("chat_last_seen_msg_id", "INTEGER NOT NULL DEFAULT 0"),
                ("chat_session_id", "TEXT NOT NULL DEFAULT ''"),
            ):
                if col_name not in ag_cols:
                    conn.execute(f"ALTER TABLE agent_state ADD COLUMN {col_name} {col_def}")

            # Backfill per-model delta cursors for all 3 seats without altering existing cursors.
            proj_ids = [int(r[0]) for r in conn.execute("SELECT id FROM projects").fetchall()]
            for pid in proj_ids:
                for agent in VALID_AGENTS:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO agent_state (project_id, agent, last_seen_msg_id, cli_session_id)
                        VALUES (?, ?, 0, '')
                        """,
                        (pid, agent),
                    )

    # --- Projects ---
    def create_project(
        self,
        name: str,
        folder: str,
        extra_folders: list[str],
        brief: str,
        *,
        roles: dict[str, str] | None = None,
        speaker: str | None = None,
    ) -> dict[str, Any]:
        now = utc_now()
        resolved_roles = dict(DEFAULT_V02_ROLES)
        if roles:
            for k in ("planner", "builder", "checker_1", "checker_2"):
                if k in roles and roles[k]:
                    val = roles[k].strip().lower()
                    allowed = VALID_CHECKER_VALUES if k in ("checker_1", "checker_2") else VALID_AGENTS
                    if val in allowed:
                        resolved_roles[k] = val
        resolved_speaker = (speaker or DEFAULT_SPEAKER).strip().lower()
        if resolved_speaker not in VALID_AGENTS:
            resolved_speaker = DEFAULT_SPEAKER

        with self.connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO projects (
                    name, folder, extra_folders, brief, stage,
                    role_planner, role_builder, role_checker_1, role_checker_2, speaker,
                    created_at
                )
                VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)
                """,
                (
                    name.strip(),
                    folder.strip(),
                    json.dumps(extra_folders),
                    brief.strip(),
                    resolved_roles["planner"],
                    resolved_roles["builder"],
                    resolved_roles["checker_1"],
                    resolved_roles["checker_2"],
                    resolved_speaker,
                    now,
                ),
            )
            pid = int(cur.lastrowid)
            for agent in VALID_AGENTS:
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
        if "last_gate" in fields:
            gate = fields.pop("last_gate")
            fields["last_gate_json"] = json.dumps(gate) if gate is not None else ""
        if "baseline_manifest" in fields:
            bm = fields.pop("baseline_manifest")
            fields["baseline_manifest_json"] = json.dumps(bm) if bm is not None else ""
        if "model_prefs" in fields:
            mp = fields.pop("model_prefs")
            fields["model_prefs_json"] = json.dumps(mp) if isinstance(mp, dict) else "{}"
        allowed = {
            "stage",
            "active_agent",
            "active_model",
            "last_review_score",
            "extra_folders",
            "role_planner",
            "role_builder",
            "role_checker_1",
            "role_checker_2",
            "speaker",
            "last_gate_json",
            "baseline_manifest_json",
            "last_chat_target",
            "auto_summary",
            "strength_mode", "model_prefs_json",
        }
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
        roles = {
            "planner": d.get("role_planner") or DEFAULT_V02_ROLES["planner"],
            "builder": d.get("role_builder") or DEFAULT_V02_ROLES["builder"],
            "checker_1": d.get("role_checker_1") or DEFAULT_V02_ROLES["checker_1"],
            "checker_2": d.get("role_checker_2") or DEFAULT_V02_ROLES["checker_2"],
        }
        d["roles"] = roles
        d["role_warnings"] = check_role_warnings(roles)
        raw_gate = d.get("last_gate_json") or ""
        try:
            d["last_gate"] = json.loads(raw_gate) if raw_gate else None
        except json.JSONDecodeError:
            d["last_gate"] = None
        raw_bm = d.get("baseline_manifest_json") or ""
        try:
            d["baseline_manifest"] = json.loads(raw_bm) if raw_bm else None
        except json.JSONDecodeError:
            d["baseline_manifest"] = None
        raw_mp = d.get("model_prefs_json") or ""
        try:
            mp_parsed = json.loads(raw_mp) if raw_mp else {}
        except json.JSONDecodeError:
            mp_parsed = {}
        d["model_prefs"] = {
            ag: {
                "model": str((mp_parsed.get(ag) or {}).get("model") or "auto"),
                "strength": str((mp_parsed.get(ag) or {}).get("strength") or "auto"),
            }
            for ag in VALID_AGENTS
        }
        if (mp_parsed.get("gemini") or {}).get("slug"):
            d["model_prefs"]["gemini"]["slug"] = mp_parsed["gemini"]["slug"]
        return d

    # --- Messages & Delta Cursors ---
    def add_message(
        self,
        project_id: int,
        sender: str,
        content: str,
        kind: str = "chat",
        model: str = "",
        first_word_ms: int | None = None,
        total_ms: int | None = None,
        strength: str = "",
        used_auto: bool | None = None,
        auto_info: dict | None = None,
        files: list[dict] | None = None,
    ) -> dict[str, Any]:
        now = utc_now()
        job = current_job.get()
        chat = job and job.action in {"chat", "summarise"} and job.project_id == project_id
        audience = ",".join(job.agents) if chat else ""
        question_id = job.question_id if chat else None
        title = job.title if chat and sender == "zilla" else ""
        with self.connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO messages (project_id, sender, kind, model, strength, content, first_word_ms, total_ms, created_at, used_auto, auto_info, question_id, audience, job_title, files)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (project_id, sender, kind, model, strength or "", content, first_word_ms, total_ms, now, used_auto, json.dumps(auto_info), question_id, audience, title, json.dumps(files or [])),
            )
            mid = int(cur.lastrowid)
            if chat and sender == "zilla":
                job.question_id = mid
            row = conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
        return _message(row)

    def rename_question(self, project_id: int, question_id: int, title: str) -> bool:
        with self.connect() as conn:
            return bool(conn.execute(
                "UPDATE messages SET job_title=? WHERE project_id=? AND id=? AND sender='zilla' AND kind='chat'",
                (title, project_id, question_id),
            ).rowcount)

    def update_web_recap(self, project_id: int, message_id: int, content: str) -> None:
        with self.connect() as conn:
            conn.execute(
                "UPDATE messages SET content=? WHERE project_id=? AND id=? AND model='web-recap'",
                (content, project_id, message_id),
            )

    def get_messages(self, project_id: int, after_id: int = 0) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM messages WHERE project_id = ? AND id > ? ORDER BY id ASC",
                (project_id, after_id),
            ).fetchall()
        return [_message(r) for r in rows]

    def get_agent_state(self, project_id: int, agent: str) -> dict[str, Any]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM agent_state WHERE project_id = ? AND agent = ?",
                (project_id, agent),
            ).fetchone()
        if not row:
            return {
                "project_id": project_id,
                "agent": agent,
                "last_seen_msg_id": 0,
                "cli_session_id": "",
                "chat_last_seen_msg_id": 0,
                "chat_session_id": "",
            }
        return dict(row)

    def set_agent_state(
        self,
        project_id: int,
        agent: str,
        last_seen_msg_id: int | None = None,
        cli_session_id: str | None = None,
        *,
        chat_last_seen_msg_id: int | None = None,
        chat_session_id: str | None = None,
    ) -> None:
        current = self.get_agent_state(project_id, agent)
        new_seen = current["last_seen_msg_id"] if last_seen_msg_id is None else last_seen_msg_id
        new_sess = current["cli_session_id"] if cli_session_id is None else cli_session_id
        new_chat_seen = current["chat_last_seen_msg_id"] if chat_last_seen_msg_id is None else chat_last_seen_msg_id
        new_chat_sess = current["chat_session_id"] if chat_session_id is None else chat_session_id
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO agent_state (
                    project_id, agent, last_seen_msg_id, cli_session_id,
                    chat_last_seen_msg_id, chat_session_id
                )
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(project_id, agent) DO UPDATE SET
                    last_seen_msg_id = excluded.last_seen_msg_id,
                    cli_session_id = excluded.cli_session_id,
                    chat_last_seen_msg_id = excluded.chat_last_seen_msg_id,
                    chat_session_id = excluded.chat_session_id
                """,
                (project_id, agent, new_seen, new_sess, new_chat_seen, new_chat_sess),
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
        strength: str = "",
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO turns (
                    project_id, agent, model, strength, phase, delta_chars, full_chars,
                    input_tokens, cache_read_tokens, output_tokens, duration_ms, ok, error, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    agent,
                    model,
                    strength or "",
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

    def dismiss_missing_card(self, project_id: int, card_id: int) -> dict[str, Any] | None:
        """Closes a missing card without saving any fact or touching already-answered cards."""
        with self.connect() as conn:
            existing = conn.execute(
                "SELECT * FROM missing_cards WHERE id = ? AND project_id = ?",
                (card_id, project_id),
            ).fetchone()
            if not existing:
                return None
            if not existing["resolved"]:
                conn.execute(
                    "UPDATE missing_cards SET answer = '', resolved = 1 WHERE id = ? AND project_id = ? AND resolved = 0",
                    (card_id, project_id),
                )
            row = conn.execute(
                "SELECT * FROM missing_cards WHERE id = ? AND project_id = ?",
                (card_id, project_id),
            ).fetchone()
        return dict(row) if row else None

    def dismiss_all_missing_cards(self, project_id: int) -> int:
        """Closes all open missing cards for a project without saving any facts."""
        with self.connect() as conn:
            cur = conn.execute(
                "UPDATE missing_cards SET answer = '', resolved = 1 WHERE project_id = ? AND resolved = 0",
                (project_id,),
            )
            return int(cur.rowcount or 0)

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

    # --- Provider Limits (passive Claude rate_limit_event storage) & Today Usage ---
    def save_provider_limit(self, provider: str, payload: dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO provider_limits (provider, payload_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(provider) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    updated_at = excluded.updated_at
                """,
                (provider.strip().lower(), json.dumps(payload), utc_now()),
            )

    def get_provider_limit(self, provider: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT payload_json, updated_at FROM provider_limits WHERE provider = ?",
                (provider.strip().lower(),),
            ).fetchone()
        if not row:
            return None
        try:
            data = json.loads(row["payload_json"])
            if isinstance(data, dict) and not data.get("written_at"):
                data["written_at"] = row["updated_at"]
            return data if isinstance(data, dict) else None
        except json.JSONDecodeError:
            return None

    def get_today_usage(self) -> dict[str, dict[str, Any]]:
        """
        Aggregates what SplitDeck itself has used per AI today (local calendar day).
        Keeps FakeGPT turns separate from real GPT usage.
        """
        local_today = datetime.now().astimezone().date()
        summary: dict[str, dict[str, Any]] = {
            ag: {
                "turns": 0,
                "fake_turns": 0,
                "input_tokens": 0,
                "cache_read_tokens": 0,
                "output_tokens": 0,
                "tokens_reported": False,
            }
            for ag in VALID_AGENTS
        }
        with self.connect() as conn:
            rows = conn.execute("SELECT * FROM turns ORDER BY id ASC").fetchall()

        for r in rows:
            ag = str(r["agent"] or "").strip().lower()
            if ag not in summary:
                continue
            try:
                dt = datetime.fromisoformat(str(r["created_at"]))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                if dt.astimezone().date() != local_today:
                    continue
            except ValueError:
                continue

            is_fake = str(r["model"] or "").strip().upper() == "FAKE GPT"
            if is_fake:
                summary[ag]["fake_turns"] += 1
                continue

            bucket = summary[ag]
            bucket["turns"] += 1
            in_tok = int(r["input_tokens"] or 0)
            cache_tok = int(r["cache_read_tokens"] or 0)
            out_tok = int(r["output_tokens"] or 0)
            bucket["input_tokens"] += in_tok
            bucket["cache_read_tokens"] += cache_tok
            bucket["output_tokens"] += out_tok
            if in_tok > 0 or cache_tok > 0 or out_tok > 0:
                bucket["tokens_reported"] = True

        return summary

    def get_voice_monthly_limit(self, default_limit: int = 20_000) -> int:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT value FROM app_settings WHERE key = 'voice_monthly_limit'"
            ).fetchone()
        if not row:
            return default_limit
        try:
            val = int(row["value"])
            return val if val >= 0 else default_limit
        except (TypeError, ValueError):
            return default_limit

    def set_voice_monthly_limit(self, limit: int) -> int:
        clean = max(0, int(limit))
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO app_settings (key, value, updated_at)
                VALUES ('voice_monthly_limit', ?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
                """,
                (str(clean), utc_now()),
            )
        return clean

    def get_voice_chars_month(self, month: str) -> int:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT chars_sent FROM voice_usage WHERE month = ?",
                (month,),
            ).fetchone()
        return int(row["chars_sent"]) if row else 0

    def add_voice_chars(self, month: str, chars: int) -> int:
        delta = max(0, int(chars))
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO voice_usage (month, chars_sent, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(month) DO UPDATE SET
                    chars_sent = voice_usage.chars_sent + excluded.chars_sent,
                    updated_at = excluded.updated_at
                """,
                (month, delta, utc_now()),
            )
            row = conn.execute("SELECT chars_sent FROM voice_usage WHERE month = ?", (month,)).fetchone()
        return int(row["chars_sent"]) if row else delta

    def get_message_by_id(self, project_id: int, message_id: int) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM messages WHERE project_id = ? AND id = ?",
                (project_id, message_id),
            ).fetchone()
        return _message(row) if row else None

    def get_coach_note(
        self,
        project_id: int,
        message_id: int,
        style: str,
        level: str,
    ) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT * FROM coach_notes
                WHERE project_id = ? AND message_id = ? AND style = ? AND level = ?
                """,
                (project_id, message_id, style, level),
            ).fetchone()
        return dict(row) if row else None

    def save_coach_note(
        self,
        project_id: int,
        message_id: int,
        style: str,
        level: str,
        content: str,
        speaker: str = "",
    ) -> dict[str, Any]:
        now = utc_now()
        with self.connect() as conn:
            conn.execute(
                """
                INSERT INTO coach_notes (project_id, message_id, style, level, content, speaker, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(message_id, style, level) DO UPDATE SET
                    content = excluded.content,
                    speaker = excluded.speaker,
                    created_at = excluded.created_at
                """,
                (project_id, message_id, style, level, content, speaker, now),
            )
            row = conn.execute(
                """
                SELECT * FROM coach_notes
                WHERE project_id = ? AND message_id = ? AND style = ? AND level = ?
                """,
                (project_id, message_id, style, level),
            ).fetchone()
        return dict(row) if row else {
            "project_id": project_id,
            "message_id": message_id,
            "style": style,
            "level": level,
            "content": content,
            "speaker": speaker,
            "created_at": now,
        }
