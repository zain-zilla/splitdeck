"""Local studio countdown. The browser can choose only the next fixed step."""
from contextlib import closing
from pathlib import Path
from secrets import token_hex
import json
import sqlite3
from tempfile import TemporaryDirectory
from threading import Lock
import unittest

from .sample_git import snapshot

BRANCH = "studio-countdown"
BUILD = '''def countdown(start):
    """Count down to the recording cue."""
    return list(range(start, -2, -1))
'''
FIX = BUILD.replace("-2,", "-1,")


class CountdownTests(unittest.TestCase):
    def test_starts_at_three(self):
        self.assertEqual(self.ticks[0], 3)

    def test_one_second_steps(self):
        self.assertTrue(all(a - b == 1 for a, b in zip(self.ticks, self.ticks[1:])))

    def test_stops_at_zero(self):
        self.assertEqual(self.ticks[-1], 0)


def check(project, expected):
    # Run only our two fixed programs, never edits made outside this demo.
    data = (project / "countdown.py").read_bytes()
    if data != expected.encode():
        raise ValueError("Sample changed")
    namespace = {"__builtins__": {"list": list, "range": range}}
    exec(compile(data, "countdown.py", "exec"), namespace)
    ticks = namespace["countdown"](3)
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(CountdownTests)
    for case in suite:
        case.ticks = ticks
    result = unittest.TestResult()
    suite.run(result)
    failed = [case._testMethodName for case, _ in result.failures]
    if result.errors or failed != (["test_stops_at_zero"] if expected == BUILD else []):
        raise ValueError("Unexpected test result")
    return dict(ticks=ticks, passed=result.testsRun - len(failed), failed=failed)


class Story:
    def __init__(self):
        self.lock = Lock()
        self.reset()

    def reset(self):
        self.temp = TemporaryDirectory(prefix="splitdeck-demo-")
        self.root = Path(self.temp.name)
        self.project = self.root / "Studio"
        self.project.mkdir()
        (self.project / "README.md").write_bytes(b"# Studio\nTools for recording sessions.\n")
        base = snapshot(self.project, "main", "Start Studio")
        self.database = self.root / "story.sqlite"
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE story (revision, stage, head, report)")
            db.execute("INSERT INTO story VALUES (?, 'start', ?, '{}')", (token_hex(12), base))

    def close(self):
        self.temp.cleanup()

    def state(self):
        with self.lock:
            return self._state()

    def _state(self):
        with closing(sqlite3.connect(self.database)) as db:
            revision, stage, head, report = db.execute("SELECT * FROM story").fetchone()
        result = dict(stage=stage, revision=revision, head=head[:7], branch="main")
        if stage in ("built", "bug", "ready"):
            expected = FIX if stage == "ready" else BUILD
            result.update(branch=BRANCH, code=expected)
            result.update(json.loads(report))
        return result

    def advance(self, action, revision):
        with self.lock:
            with closing(sqlite3.connect(self.database)) as db:
                current, stage, head, report = db.execute("SELECT * FROM story").fetchone()
            if current != revision:
                return None
            if action == "reset":
                self.close()
                self.reset()
                return self._state()
            if (stage, action) == ("start", "plan"):
                stage = "plan"
            elif (stage, action) == ("plan", "build"):
                (self.project / "countdown.py").write_bytes(BUILD.encode())
                head = snapshot(self.project, BRANCH, "Add recording countdown", head)
                stage = "built"
            elif (stage, action) == ("built", "test"):
                report = json.dumps(check(self.project, BUILD))
                stage = "bug"
            elif (stage, action) == ("bug", "fix"):
                (self.project / "countdown.py").write_bytes(FIX.encode())
                report = json.dumps(check(self.project, FIX))
                head = snapshot(self.project, BRANCH, "Stop at zero", head)
                stage = "ready"
            else:
                return None
            with closing(sqlite3.connect(self.database)) as db, db:
                db.execute("UPDATE story SET revision=?, stage=?, head=?, report=?",
                           (token_hex(12), stage, head, report))
            return self._state()
