"""Symbols on top keep their names for screen readers. One host button, no second one."""
from pathlib import Path
import re

HTML = Path("static/index.html").read_text(encoding="utf8")


def test_every_symbol_has_a_name():
    for name in ("btnViewComic", "btnViewList", "btnFocus", "btnCode", "btnSources", "btnMap", "btnComicMore", "btnComicEarlier", "btnComicLater"):
        tag, body = re.search(rf'(<button id="{name}"[^>]*>)(.*?)</button>', HTML, re.S).groups()
        assert "aria-label=" in tag and 'class="top-icon"' in body and 'class="top-name"' in body, name


def test_sound_lives_in_more_and_host_box_is_gone():
    more = HTML[HTML.index('id="comicMorePanel"'):]
    assert more.index("comicMoreFocus") < more.index("comicMoreSound") < more.index("comic-more-row")
    assert "comicSwapHost" not in HTML
    assert Path("static/look/shell_punk3.webp").stat().st_size < 400_000


def test_every_symbol_moves_but_never_in_calm_mode():
    css = Path("static/top-icons.css").read_text(encoding="utf8")
    moves = css[css.index("@media (prefers-reduced-motion:no-preference)"):]
    for name in ("btnViewComic", "btnViewList", "btnFocus", "btnCode", "btnSources", "btnMap", "btnComicMore", "btnComicEarlier", "btnComicLater"):
        body = re.search(rf'<button id="{name}".*?</button>', HTML, re.S).group()
        assert "m1" in body and f"#{name}" in moves, name
    assert not [line for line in moves.splitlines() if ":hover" in line and "body:not(.calm)" not in line]
    assert "animation-name" not in css[:css.index("@media (prefers-reduced-motion:no-preference)")]
