"""Automatic tests without a window:  python -m okbox.test_ok_box"""
import http.client, json, subprocess, sys, threading, time, unittest
from pathlib import Path
import tempfile
from . import ok_box, ok_hook, channel

RUN = "python okbox-test.py"


def real_input(app, command=RUN):
    """The JSON shape from the official guide of each app."""
    if app == "agy":
        return {"toolCall": {"id": "1", "name": "run_command", "args": {"CommandLine": command, "BypassSandbox": False, "IsDaemon": False}},
                "stepIdx": 19, "conversationId": "c", "workspacePaths": ["C:\\x"], "hookEventName": "PreToolUse", "cwd": "C:\\x"}
    data = {"session_id": "s", "transcript_path": None, "cwd": "C:\\x", "permission_mode": "default", "hook_event_name": "PermissionRequest",
            "tool_name": "PowerShell" if app == "claude" else "Bash", "tool_input": {"command": command, "description": None}}
    return data | ({"turn_id": "t", "model": "m"} if app == "codex" else {})


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(setattr, channel, "KEY", channel.KEY)
        self.addCleanup(setattr, ok_box, "LOG", ok_box.LOG)
        self.addCleanup(setattr, ok_hook, "PORT", ok_hook.PORT)
        channel.KEY = Path(tmp.name) / "key"
        ok_box.LOG = Path(tmp.name) / "log"
        self.old = ok_box.WAIT
        ok_box.WAIT = 5
        self.desk = ok_box.Desk()
        self.server = ok_box.make_server(self.desk, 0)
        ok_hook.PORT = self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(.03,), daemon=True).start()

    def tearDown(self):
        ok_box.WAIT = self.old
        self.server.shutdown()
        self.server.server_close()

    def click(self, answer, reason=""):
        def later():
            self.card = self.desk.new.get(timeout=5)
            self.desk.decide(self.card, answer, reason)
        threading.Thread(target=later, daemon=True).start()

    def hook(self, app, data):
        raw = data if isinstance(data, bytes) else json.dumps(data).encode()
        return ok_hook.main(app, raw)

    def test_allow_no_and_none_for_every_app(self):
        for app in ("claude", "codex", "agy"):
            self.click("allow")
            out = self.hook(app, real_input(app))
            if app == "agy":
                self.assertEqual(out, {"decision": "auto_approve"})
            else:
                self.assertEqual(out, {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}})
            self.click("deny", "not today")
            text = json.dumps(self.hook(app, real_input(app)))
            self.assertIn("deny", text)
            self.assertIn("not today", text)
            self.click("none")
            self.assertEqual(self.hook(app, real_input(app)), {"decision": "ask"} if app == "agy" else None)

    def test_all_commands_and_unrelated_tools(self):
        for app in ("agy", "claude", "codex"):
            self.click("deny")
            self.assertIn("deny", json.dumps(self.hook(app, real_input(app, "npm test"))))
        other = real_input("agy")
        other["toolCall"]["name"] = "write_file"
        self.assertEqual(self.hook("agy", other), {"decision": "allow"})
        self.assertTrue(self.desk.new.empty())

    def test_no_answer_in_time(self):
        ok_box.WAIT = 1
        self.assertIsNone(self.hook("claude", real_input("claude")))
        card = self.desk.new.get()
        self.assertFalse(self.desk.decide(card, "allow"))      # a late click does nothing

    def test_window_closed(self):
        threading.Timer(.5, lambda: self.desk.close([])).start()
        self.assertEqual(self.hook("agy", real_input("agy")), {"decision": "ask"})
        self.assertEqual(self.hook("agy", real_input("agy")), {"decision": "ask"})

    def test_box_not_running_or_broken_input(self):
        for raw in (b"", b"{", b"[]", b"null", b"\xff\xfe", b'{"toolCall":5}'):
            self.assertEqual(self.hook("agy", raw), {"decision": "ask"}, raw)
            self.assertIsNone(self.hook("claude", raw))
        ok_hook.PORT = 9
        self.assertEqual(self.hook("agy", real_input("agy")), {"decision": "ask"})
        self.assertIsNone(self.hook("codex", real_input("codex")))

    def test_strange_answer_is_never_allow(self):
        for answer in ("yes", "", None, "ALLOW", 1, "normal2"):
            self.assertEqual(ok_hook.result("agy", answer), {"decision": "ask"})
            self.assertIsNone(ok_hook.result("claude", answer))

    def test_two_questions_at_the_same_time(self):
        out = {}
        jobs = [threading.Thread(target=lambda a=a: out.update({a: self.hook(a, real_input(a, f"{RUN} {a}"))})) for a in ("claude", "agy")]
        [j.start() for j in jobs]
        cards = [self.desk.new.get(timeout=5) for _ in jobs]
        for c in cards:
            self.desk.decide(c, "allow" if c.app == "agy" else "deny")
        [j.join() for j in jobs]
        self.assertEqual(out["agy"], {"decision": "auto_approve"})
        self.assertIn("deny", json.dumps(out["claude"]))

    def test_long_command_cannot_be_allowed(self):
        self.click("allow")
        self.assertIsNone(self.hook("claude", real_input("claude", RUN + " " + "x" * 30_000)))
        self.assertFalse(self.card.readable)

    def test_secrets_and_tricks(self):
        for secret in ("API_KEY=abcd1234", "--token abcd1234", "password: abcd1234", "Authorization: Bearer abcd1234", "sk_abcd1234abcd1234abcd1234",
                       "ELEVENLABS_API_KEY='abcd1234'", "ghp_abcd1234abcd1234abcd1234"):
            self.assertNotIn("abcd1234", ok_box.Card("claude", "", "", f"{RUN} {secret}").command, secret)
        self.assertIn("[U+202E]", ok_box.Card("claude", "", "", "del \u202e x").command)

    def test_attack_only_a_click_can_allow(self):
        """Every address and method an AI could try. None may bring an allow."""
        good = json.dumps(dict(app="claude", folder="x", tool="x", command="x")).encode()
        waiting = threading.Thread(target=lambda: setattr(self, "victim", self.hook("claude", real_input("claude"))))
        waiting.start()
        card = self.desk.new.get(timeout=5)
        paths = ["/", "/ask", "/allow", "/answer", "/decide", "/ask/allow", "/ask?answer=allow", "/ask/1/allow", "/api/allow", "//ask", "/../ask"]
        for path in paths:
            for method in ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE", "ALLOW"):
                for body in (b"", b'{"answer":"allow"}', b'{"answer":"allow","id":1}'):
                    try:
                        line = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
                        line.request(method, path, body, {"Content-Type": "application/json"})
                        self.assertNotIn(b'"allow"', line.getresponse().read(), (method, path))
                    except (OSError, http.client.HTTPException):
                        pass
                    line.close()
        for headers in ({"Origin": "http://127.0.0.1"}, {"Origin": "null"}, {"Host": "evil.com"}, {"Host": "localhost:1"}, {"Content-Type": "text/plain"}):
            line = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
            line.request("POST", "/ask", good, {"Content-Type": "application/json"} | headers)
            self.assertEqual(line.getresponse().status, 403, headers)
            line.close()
        self.assertTrue(self.desk.new.empty())
        self.assertFalse(card.done.is_set())
        self.desk.decide(card, "deny")
        waiting.join()
        self.assertIn("deny", json.dumps(self.victim))

    def test_the_real_script(self):
        """As the apps start it: own process, JSON in, JSON out, always exit code 0."""
        script = str(Path(__file__).with_name("ok_hook.py"))
        for args, raw, want in ((["agy"], json.dumps({"toolCall": {"name":"write_file"}}), '{"decision": "allow"}'), (["agy"], "{", '{"decision": "ask"}'),
                                (["claude"], "{", ""), ([], "{}", ""), (["other"], "{}", "")):
            run = subprocess.run([sys.executable, "-I", script, *args], input=raw.encode(), capture_output=True, timeout=20)
            self.assertEqual((run.returncode, run.stdout.decode(), run.stderr), (0, want, b""))

    def test_wrong_identity(self):
        channel.KEY.write_bytes(b"!" * 32)
        self.assertEqual(self.hook("agy", real_input("agy")), {"decision":"ask"})
        self.assertTrue(self.desk.new.empty())

    def test_risks_and_history(self):
        for action in ("rm", "send", "pay", "push", "install", "settings", "../test"):
            self.assertTrue(ok_box.Card("agy", "x", "", action).red)
        for n in range(52):
            ok_box.log(ok_box.Card("agy", "x", "", f"{n} --key hush"))
        self.assertEqual(len(ok_box.history()), 50)
        self.assertNotIn("hush", str(ok_box.history()))

if __name__ == "__main__":
    unittest.main(verbosity=1)
