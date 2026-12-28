"""One pink button in More, plain words instead of robot words, one shape in Punk, a pedal in Live."""
from pathlib import Path
import re

HTML = Path("static/index.html").read_text(encoding="utf8")
CSS = Path("static/polish.css").read_text(encoding="utf8")


def test_more_has_one_loud_button():
    more = HTML[HTML.index('id="comicMorePanel"'):HTML.index('id="faceButtons"')]
    assert re.findall(r'<button id="(\w+)"[^>]*pearl', more) == ["comicMoreWhereWasI"]
    assert re.findall(r"<h4>(.*?)</h4>", more) == ["Open", "Work on it", "Set it up"]


def test_no_robot_words_on_the_screen():
    screen = HTML + "".join(Path("static", f).read_text(encoding="utf8") for f in ("app.js", "live.js", "share.js", "comic.js"))
    for word in ("DELTA CONTEXT", "Fix Loop", "+ /new", "Summary (System)", "SPEAKER SUMMARY", "ACTIVE WORKER", "AUTO MODEL SIZING", "APPROVAL NEEDED", "(0t)", "(0 tokens)"):
        assert word not in screen, word


def test_punk_has_one_corner():
    punk = CSS[CSS.index("body.comic-theme-punk :is("):]
    assert set(re.findall(r"border-radius: (\d+)px", punk)) == {"5"}


def test_the_pedal_is_small_and_still_a_button():
    live = Path("static/live.js").read_text(encoding="utf8")
    assert '<button type="button" id="liveHold">' in live
    for name in ("pedal.webp", "pedal_switch.webp"):
        assert Path("static/look", name).stat().st_size < 60_000 and name in Path("static/live.css").read_text(encoding="utf8")


def test_the_licences_are_there():
    assert Path("LICENSE").read_text(encoding="utf8").startswith("MIT License\n\nCopyright (c) 2026 ZAINSHAZ\n")
    assert "Roadie" in Path("LICENSE-ARTWORK.md").read_text(encoding="utf8") and "LICENSE-ARTWORK.md" in Path("README.md").read_text(encoding="utf8")
    for font in Path("static/look").glob("*.woff2"):    # every font brings its own licence
        assert Path(str(font).split("-latin")[0].removesuffix(".woff2") + "-LICENSE.txt").is_file(), font
