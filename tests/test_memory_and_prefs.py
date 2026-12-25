from __future__ import annotations

import sqlite3
from pathlib import Path

from app.db import Database
from app.protocol import RECAP_MAX_CHARS, build_recap_prompt


def test_separate_chat_and_work_cursors_and_sessions(tmp_path: Path):
    db = Database(tmp_path / "mem.db")
    p = db.create_project("Memory Split", str(tmp_path / "p"), [], "Initial brief")
    pid = p["id"]

    # New project defaults: quick mode starts with gpt, auto_summary=1, speaker=claude
    assert p["last_chat_target"] == "gpt"
    assert p["auto_summary"] == 1
    assert p["speaker"] == "claude"

    # Chat advances ONLY chat cursor/session; work cursor/session stays untouched!
    db.set_agent_state(pid, "claude", chat_last_seen_msg_id=15, chat_session_id="chat-sess-1")
    st = db.get_agent_state(pid, "claude")
    assert st["chat_last_seen_msg_id"] == 15
    assert st["chat_session_id"] == "chat-sess-1"
    assert st["last_seen_msg_id"] == 0
    assert st["cli_session_id"] == ""

    # Work advances ONLY work cursor/session; chat cursor/session stays untouched!
    db.set_agent_state(pid, "claude", last_seen_msg_id=8, cli_session_id="work-sess-1")
    st2 = db.get_agent_state(pid, "claude")
    assert st2["last_seen_msg_id"] == 8
    assert st2["cli_session_id"] == "work-sess-1"
    assert st2["chat_last_seen_msg_id"] == 15
    assert st2["chat_session_id"] == "chat-sess-1"


def test_recap_includes_own_answers_and_caps_at_12k_keeping_newest(tmp_path: Path):
    proj = {"id": 1, "name": "Recap Proj", "folder": str(tmp_path)}
    msgs = [
        {"id": 1, "sender": "zilla", "kind": "chat", "content": "OLD_SECRET_WORD_001 " + ("x" * 8000)},
        {"id": 2, "sender": "claude", "kind": "chat", "content": "OLD_CLAUDE_REPLY " + ("y" * 8000)},
        {"id": 3, "sender": "zilla", "kind": "chat", "content": "my word is mango"},
        {"id": 4, "sender": "claude", "kind": "chat", "content": "Got it, your word is mango."},
        {"id": 5, "sender": "zilla", "kind": "chat", "content": "What is my word?"},
    ]
    prompt, d_chars, _ = build_recap_prompt(
        agent="claude",
        phase="chat",
        project=proj,
        all_messages=msgs,
        max_chars=RECAP_MAX_CHARS,
        quick_chat_no_tools=True,
    )
    # Must keep newest messages INCLUDING Claude's own earlier answer!
    assert "my word is mango" in prompt
    assert "Got it, your word is mango." in prompt
    assert "What is my word?" in prompt
    # Older message exceeded 12k cap -> omitted AND explicitly noted!
    assert "OLD_SECRET_WORD_001" not in prompt
    assert "omitted" in prompt.lower() or "cut" in prompt.lower()
    # Quick chat no-tools rule present
    assert "no web or file tools" in prompt.lower() or "say so" in prompt.lower()
    assert d_chars <= RECAP_MAX_CHARS + 2500  # header + capped recap block


def test_migration_preserves_existing_project_speaker_and_adds_v03_columns(tmp_path: Path):
    db_path = tmp_path / "v02.db"
    # Create a v0.2 database where an existing project has speaker='gemini'
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            folder TEXT NOT NULL,
            extra_folders TEXT NOT NULL DEFAULT '[]',
            brief TEXT NOT NULL,
            stage TEXT NOT NULL DEFAULT 'ready',
            active_agent TEXT NOT NULL DEFAULT '',
            active_model TEXT NOT NULL DEFAULT '',
            last_review_score INTEGER,
            role_planner TEXT NOT NULL DEFAULT 'claude',
            role_builder TEXT NOT NULL DEFAULT 'gemini',
            role_checker_1 TEXT NOT NULL DEFAULT 'claude',
            role_checker_2 TEXT NOT NULL DEFAULT 'gpt',
            speaker TEXT NOT NULL DEFAULT 'gemini',
            last_gate_json TEXT NOT NULL DEFAULT '',
            baseline_manifest_json TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            sender TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            model TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE agent_state (
            project_id INTEGER NOT NULL,
            agent TEXT NOT NULL,
            last_seen_msg_id INTEGER NOT NULL DEFAULT 0,
            cli_session_id TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (project_id, agent)
        );
        INSERT INTO projects (name, folder, brief, speaker, created_at)
        VALUES ('Existing v0.2', 'C:\\tmp\\ex', 'Old brief', 'gemini', '2026-12-25T00:00:00+00:00');
        INSERT INTO agent_state (project_id, agent, last_seen_msg_id, cli_session_id)
        VALUES (1, 'claude', 5, 'work-c1');
        """
    )
    conn.commit()
    conn.close()

    db = Database(db_path)
    assert db.last_backup_path is not None and db.last_backup_path.exists()

    # Existing project MUST keep speaker='gemini'!
    existing = db.get_project(1)
    assert existing["speaker"] == "gemini"
    assert existing["last_chat_target"] == "gpt"
    assert existing["auto_summary"] == 1

    st = db.get_agent_state(1, "claude")
    assert st["last_seen_msg_id"] == 5
    assert st["cli_session_id"] == "work-c1"
    assert st["chat_last_seen_msg_id"] == 0
    assert st["chat_session_id"] == ""

    # New project gets speaker='claude'
    fresh = db.create_project("New v0.3", str(tmp_path / "new"), [], "New brief")
    assert fresh["speaker"] == "claude"

    # Message timing columns work
    msg = db.add_message(fresh["id"], "gpt", "Hello", kind="chat", model="gpt-default", first_word_ms=850, total_ms=1200)
    assert msg["first_word_ms"] == 850
    assert msg["total_ms"] == 1200
