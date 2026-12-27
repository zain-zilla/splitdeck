"""No test may ever wait for a real press. Tests that check the question itself replace this again."""
import pytest

from app import ok_window


@pytest.fixture(autouse=True)
def pressed_yes(request, monkeypatch):
    if "real_question" not in request.keywords:
        monkeypatch.setattr(ok_window, "confirm_plan", lambda *args: None)
    monkeypatch.setattr(ok_window, "start_box", lambda: None)
