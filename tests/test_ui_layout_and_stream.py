from __future__ import annotations

from pathlib import Path


def test_ui_wires_live_chat_stream_thinking_cards_and_lock_notice():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")

    assert "/chat/stream" in js
    assert "thinking_speaker" in js
    assert "agent_reply" in js
    assert "is thinking..." in js
    assert "409" in js
    assert "roundNotice" in html and "roundNotice" in js


def test_ui_includes_three_ai_usage_panel_and_refresh():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")

    assert "usagePanel" in html
    assert "btnRefreshUsage" in html
    assert "/api/usage" in js
    assert "not available" in js
    assert "as of " in js


def test_ui_layout_responsive_for_narrow_window_and_phone_width():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")

    # Chat column must have min-width: 0 so it never overflows or gets crushed
    assert "minmax(0, 1fr)" in html
    assert "min-width: 0" in html
    # Responsive breakpoints for narrow desktop and phone width
    assert "@media (max-width: 1079px)" in html
    assert "@media (max-width: 768px)" in html
    # Toggle buttons + drawer close controls so side panels never cover chat unintentionally
    assert "btnProjects" in html and "btnProjects" in js
    assert "drawerBackdrop" in html and "drawerBackdrop" in js
    assert "btnCloseMap" in html and "btnCloseProjects" in html
