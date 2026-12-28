"""Roadie and the Tape machine: every picture is there, small enough, and the first robot is gone."""
from pathlib import Path
import re

LOOK = Path("static/look")
CODE = Path("static/robots.js").read_text(encoding="utf8")


def test_every_part_has_its_picture_and_its_light_map():
    parts = {part for group in re.findall(r"parts:\[(.*?)\]", CODE, re.S) for part in re.findall(r'"(\w+)"', group)}
    assert {"roadie", "tape", "arm_fore", "hand_fist"} <= parts
    for part in parts:
        assert (LOOK / "robots" / f"{part}.webp").is_file(), part
        # The cuff uses the map of the open hand. The reels get their shine another way.
        if not part.startswith("reel") and part != "hand_cuff":
            assert (LOOK / "robots" / f"{part}_n.webp").is_file(), part
    for who in ("roadie", "tape"):
        assert (LOOK / "robots" / f"{who}_still.webp").is_file()


def test_the_robots_are_lighter_than_the_first_one():
    assert sum(f.stat().st_size for f in (LOOK / "robots").iterdir()) < 800_000


def test_the_first_robot_is_gone_and_who_chose_him_gets_roadie():
    assert not (LOOK / "robot").exists()
    for name in ("app.js", "comic.js", "host-face.js", "settings.js", "index.html"):
        assert "look/robot/" not in Path("static", name).read_text(encoding="utf8"), name
    assert '.replace("mask", "roadie")' in Path("static/app.js").read_text(encoding="utf8")


def test_he_works_without_a_graphics_card():
    assert "if (!gl) { ctx.drawImage(picture" in CODE and "webglcontextlost" in CODE and "swiftshader" in CODE
