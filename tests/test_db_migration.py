from __future__ import annotations

import sqlite3
from pathlib import Path

from app.db import Database
from app.protocol import DEFAULT_SPEAKER, DEFAULT_V02_ROLES, LEGACY_DEFAULT_SPEAKER, LEGACY_V01_ROLES, SELF_CHECK_WARNING


def _create_v01_db(db_path: Path) -> None:
    """Creates a genuine v0.1 SplitDeck database with one project and existing claude/gemini cursors."""
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE projects (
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
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            sender TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            model TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE agent_state (
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            agent TEXT NOT NULL,
            last_seen_msg_id INTEGER NOT NULL DEFAULT 0,
            cli_session_id TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (project_id, agent)
        );
        CREATE TABLE turns (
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
        CREATE TABLE missing_cards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            raised_by TEXT NOT NULL,
            question TEXT NOT NULL,
            answer TEXT NOT NULL DEFAULT '',
            resolved INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE approvals (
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
    conn.execute(
        "INSERT INTO projects (name, folder, extra_folders, brief, stage, created_at) VALUES (?, ?, '[]', ?, 'reviewed', '2026-12-15T00:00:00+00:00')",
        ("Old v0.1 Project", "C:\\tmp\\old", "Legacy brief"),
    )
    conn.execute("INSERT INTO agent_state (project_id, agent, last_seen_msg_id, cli_session_id) VALUES (1, 'claude', 12, 'c-old')")
    conn.execute("INSERT INTO agent_state (project_id, agent, last_seen_msg_id, cli_session_id) VALUES (1, 'gemini', 11, '')")
    conn.commit()
    conn.close()


def test_v01_migration_creates_dated_backup_preserves_roles_and_adds_gpt_cursor(tmp_path: Path):
    db_path = tmp_path / "splitdeck.db"
    _create_v01_db(db_path)

    db = Database(db_path)

    # 1. Dated backup created before migration
    assert db.last_backup_path is not None
    assert db.last_backup_path.exists()
    assert db.last_backup_path.name.startswith("splitdeck.db.bak-")

    # 2. Existing v0.1 project keeps its exact v0.1 roles and legacy speaker ('gemini')
    old_proj = db.get_project(1)
    assert old_proj is not None
    assert old_proj["roles"] == LEGACY_V01_ROLES
    assert old_proj["speaker"] == LEGACY_DEFAULT_SPEAKER
    assert old_proj["role_warnings"] == []

    # 3. Existing cursors untouched; gpt cursor backfilled at 0
    assert db.get_agent_state(1, "claude")["last_seen_msg_id"] == 12
    assert db.get_agent_state(1, "claude")["cli_session_id"] == "c-old"
    assert db.get_agent_state(1, "gemini")["last_seen_msg_id"] == 11
    assert db.get_agent_state(1, "gpt")["last_seen_msg_id"] == 0

    # 4. Opening again is idempotent (no extra backup)
    db2 = Database(db_path)
    assert db2.last_backup_path is None

    # 5. New projects get the new defaults (planner=claude, builder=gemini, checker_1=claude, checker_2=gpt, speaker=claude)
    new_proj = db2.create_project("Fresh v0.2 Project", str(tmp_path / "fresh"), [], "Build a demo")
    assert new_proj["roles"] == DEFAULT_V02_ROLES
    assert new_proj["speaker"] == DEFAULT_SPEAKER
    assert new_proj["role_warnings"] == []
    assert db2.get_agent_state(new_proj["id"], "gpt")["last_seen_msg_id"] == 0


def test_self_check_role_warning_on_update(tmp_path: Path):
    db = Database(tmp_path / "roles.db")
    p = db.create_project("Self Check Test", str(tmp_path / "p"), [], "Brief")
    assert p["role_warnings"] == []

    db.update_project(p["id"], role_builder="gemini", role_checker_1="gemini")
    updated = db.get_project(p["id"])
    assert updated["role_warnings"] == [SELF_CHECK_WARNING]
