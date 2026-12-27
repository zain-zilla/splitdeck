"""Symbols on top keep their names for screen readers. One host button, no second one."""
from pathlib import Path
import re

HTML = Path("static/index.html").read_text(encoding="utf8")


def test_every_symbol_has_a_name():
    for name in ("btnViewComic", "btnViewList", "btnFocus", "btnCode", "btnMap", "btnComicMore", "btnComicEarlier", "btnComicLater"):
        tag, body = re.search(rf'(<button id="{name}"[^>]*>)(.*?)</button>', HTML, re.S).groups()
        assert "aria-label=" in tag and 'class="top-icon"' in body and 'class="top-name"' in body, name


def test_sound_lives_in_more_and_host_box_is_gone():
    more = HTML[HTML.index('class="comic-more-grid"'):]
    assert more.index("comicMoreSound") < more.index("comicMoreFocus")
    assert "comicSwapHost" not in HTML
    assert Path("static/look/shell_punk3.webp").stat().st_size < 400_000
