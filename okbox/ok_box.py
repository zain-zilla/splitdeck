"""SplitDeck native OK box. Only the mouse in this window can grant a request."""
import json, queue, re, sys, threading, time, unicodedata
from datetime import datetime
from . import channel
from .rules import OWN, describe

PORT, WAIT = channel.PORT, 120
LOG = channel.HOME / "answers.json"
LOG_LOCK = threading.Lock()
APPS = {"deck": ("SplitDeck", "#755096"), "claude": ("Claude", "#a34f1c"), "codex": ("Codex", "#2f6b45"), "agy": ("Antigravity", "#2f5f8a")}
TOO_LONG = 20_000

# A command may contain an unquoted password almost anywhere. Source code needs
# narrower rules so names, annotations, comparisons and expressions stay visible.
QUOTED = r"""(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')"""
VALUE = rf"""({QUOTED}|[^\s,;]+)"""
FIELD = r"""(?i:\b[\w-]*(?:key|api[_-]?key[_-]?id|password|passphrase|[_-]pass|token|secret|pwd|passwd|authorization)["']?)"""
ASSIGN = rf"""{FIELD}(?:\s*:\s*[\w.]+)?[ \t]*(?:=(?!=)|:)[ \t]*"""
COMPARE = r"""(?i:\b[\w-]*(?:password|passwd|pwd|passphrase|secret|token|api_key))\s*[!=]==?\s*"""
DEFAULT = rf"""(?:os\.)?getenv\(\s*["']{FIELD}\s*,\s*"""
PREFIX = rf"(?:{ASSIGN}|{COMPARE}|{DEFAULT})"
LITERAL = re.compile(rf"""({PREFIX})([rbufRBUF]*)({QUOTED}|["'])""")
COMMAND = re.compile(rf"({PREFIX}(?:(?i:basic|bearer)[ \t]+)?)" + VALUE)
ENV_VALUE = re.compile(
    rf"^([+ -]?\s*(?:export\s+)?(?:(?=[A-Z_][A-Z_0-9]*=){FIELD}=|(?i:api[_-]?key[_-]?id):\s*))"
    r"(?!(?:None|True|False|null|lambda)\b)([\w@!%-]+)(?=\s*(?:#.*)?$)")
# mysql -p<value> cannot reliably be distinguished from unrelated -p options.
USER = r"""(?<!\w)(?:-u(?:[ \t]+|=)?|--user(?:[ \t]+|=))"""
SECRETS = [
    re.compile(r"(?s)()(-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$))"),
    re.compile(r"(?i)(://(?:[^/ :@\s]+:)?)([^/@\s]+)(?=@)"),
    re.compile(rf'({USER}"[^":\r\n]*:)((?:\\.|[^"\\\r\n])*)'),
    re.compile(rf"({USER}'[^':\r\n]*:)([^'\r\n]*)"),
    re.compile(rf"""({USER}[^'":\s]*:)""" + VALUE),
    re.compile(r"(?i)(--?(?:api-?key|key|token|secret|password|pwd)[ \t]+)" + VALUE),
    re.compile(r"(?i)(\bAuthorization:\s*(?:basic|bearer)\s+)" + VALUE),
    re.compile(r"()\b((?:sk|xi|gh[pousr]|github_pat|glpat|AKIA|AIza|xox[baprs])[-_]?[A-Za-z0-9_-]{16,})"),
]
PROSE = re.compile(r"(?i)(\b(?:bearer|password|passwd|pwd)[ \t]+)(?![ \t:=])" + VALUE)


def hide_common(text):
    for rule in SECRETS:
        text = rule.sub(r"\1[hidden]", text)
    return text


def hide_code_values(text):
    """Mask literal credentials without concealing executable expressions."""
    problem = "Cannot separate a secret from code. Move the value out of the source before review."

    def literal(match):
        prefix, modifier, value = match.groups()
        quote = value[0]
        if len(value) == 1 and text.count(quote, 0, match.start(3)) % 2:
            return match.group()                # it closes a text such as "secret:", so there is no value here
        if len(value) == 1 or text.startswith(quote, match.end()):
            raise ValueError(problem)
        if "f" not in modifier.lower():
            return prefix + modifier + "[hidden]"
        # An f-string is mostly code: hide the fixed words, show what is computed.
        parts = re.split(r"(\{[^{}]*\})", value[1:-1])
        if any("{" in p or "}" in p for p in parts[::2]) or any("'" in p or '"' in p for p in parts[1::2]):
            raise ValueError(problem)
        parts[::2] = ["[hidden]" if p else "" for p in parts[::2]]
        return prefix + modifier + quote + "".join(parts) + quote

    text = LITERAL.sub(literal, text)
    # An unfinished call could instead be a bare password containing '('.
    if re.search(ASSIGN + r"[\w.]+\([^)\s]+$", text):
        raise ValueError(problem)
    text = ENV_VALUE.sub(r"\1[hidden]", text)
    return hide_common(text)


def hide_secrets(text):
    def assignment(match):
        prefix, value = match.groups()
        if re.fullmatch(r"[\w.]+\(\)", value):
            return match.group()
        return prefix + "[hidden]"

    return COMMAND.sub(assignment, PROSE.sub(r"\1[hidden]", hide_common(text)))


def show_tricks(text):
    """Invisible letters can make a command look harmless. Show them."""
    return "".join(c if c in "\n\t" or unicodedata.category(c) not in ("Cc", "Cf", "Co", "Cn", "Zl", "Zp")
                   else f"[U+{ord(c):04X}]" for c in text)


class Card:
    def __init__(self, app, folder, tool, command):
        self.app, self.folder, self.tool = app, show_tricks(hide_secrets(folder))[:500], show_tricks(hide_secrets(tool))[:80]
        self.command = show_tricks(hide_secrets(command))
        self.red, self.sentence = OWN.get(tool) or describe(command, folder) if app == "deck" else describe(command, folder)
        self.length = len(command)
        self.done, self.answer, self.reason = threading.Event(), "none", ""
        self.until = time.monotonic() + WAIT

    @property
    def readable(self):
        return len(self.command) <= TOO_LONG


class Desk:
    """Keeps the waiting questions. Only the window calls decide()."""

    def __init__(self):
        self.pending, self.serial, self.focus = set(), 0, threading.Event()
        self.new, self.lock, self.open = queue.Queue(), threading.Lock(), True

    def ask(self, card):
        with self.lock:
            if not self.open:
                return "none", ""
            self.pending.add(card)
            self.serial += 1
            self.new.put(card)
        card.done.wait(max(0, card.until - time.monotonic()))
        self.decide(card, "none", "no answer in time")
        log(card)
        return card.answer, card.reason if card.answer == "deny" else ""

    def decide(self, card, answer, reason=""):
        with self.lock:
            if card.done.is_set():
                return False                       # the first answer counts, a late click does nothing
            if answer == "allow" and (not card.readable or time.monotonic() >= card.until):
                answer = "none"
            card.answer, card.reason = answer, show_tricks(hide_secrets(" ".join(reason.split())))[:500]
            self.pending.discard(card)
            card.done.set()
            return True

    def close(self, cards):
        with self.lock:
            self.open = False
        while not self.new.empty():
            cards.append(self.new.get())
        for card in cards:
            self.decide(card, "none", "window closed")


def history():
    try:
        items = json.loads(LOG.read_text(encoding="utf8"))[-50:]
        for item in items:
            for field in ("folder", "command", "tool", "reason"):
                if field in item:
                    item[field] = hide_secrets(item[field])
        return items
    except (ValueError, OSError):
        return []


def log(card):
    item = dict(time=datetime.now().isoformat(timespec="seconds"), app=card.app, folder=card.folder, tool=card.tool,
                command=card.command[:4000], answer=card.answer, reason=hide_secrets(card.reason))
    with LOG_LOCK:
        try:
            tmp = LOG.with_suffix(".tmp")
            tmp.write_text(json.dumps((history() + [item])[-50:]), encoding="utf8")
            tmp.replace(LOG)
        except OSError:
            pass


def make_server(desk, port=PORT):
    def dispatch(body):
        if body.get("action") in ("status", "focus"):
            if body["action"] == "focus":
                desk.focus.set()
            with desk.lock:
                return dict(open=desk.open, waiting=len(desk.pending), serial=desk.serial)
        values = [body[k] for k in ("app", "folder", "tool", "command")]
        if not all(isinstance(v, str) for v in values) or values[0] not in APPS or not values[3].strip():
            raise ValueError
        answer, reason = desk.ask(Card(*values))
        return dict(answer=answer, reason=reason)
    return channel.Server(dispatch, port)


class Window:
    BG, PAPER, INK, SOFT = "#f7f0e1", "#fffaf0", "#3b342c", "#665c50"

    def __init__(self, desk):
        import tkinter as tk
        from tkinter import font
        self.tk, self.desk, self.cards, self.shown = tk, desk, [], None
        root = self.root = tk.Tk()
        root.title("SplitDeck · OK box")
        root.configure(bg=self.BG)
        root.geometry("820x640")
        root.minsize(700, 560)
        have = set(font.families())
        face = next((f for f in ("Atkinson Hyperlegible", "Lexend", "Verdana") if f in have), "TkDefaultFont")
        code = next((f for f in ("Cascadia Mono", "Consolas") if f in have), "TkFixedFont")
        big, text, small = (face, 17, "bold"), (face, 12), (face, 12)

        self.strip = tk.Frame(root, bg=self.BG, height=10)
        self.strip.pack(fill="x")
        page = tk.Frame(root, bg=self.BG, padx=22, pady=14)
        page.pack(fill="both", expand=True)
        self.title = tk.Label(page, font=big, bg=self.BG, fg=self.INK, anchor="w", justify="left")
        self.title.pack(fill="x")
        self.info = tk.Label(page, font=text, bg=self.BG, fg=self.SOFT, anchor="w", justify="left", wraplength=700)
        self.info.pack(fill="x", pady=(4, 10))

        self.buttons = tk.Frame(page, bg=self.BG)
        self.buttons.pack(side="bottom", fill="x", pady=(12, 0))
        self.allow = self.button("Allow once", "#2f6b45", None, text)
        self.allow.bind("<ButtonPress-1>", self.press)
        self.allow.bind("<ButtonRelease-1>", self.release)
        self.no = self.button("No", "#8f2f2f", lambda: self.answer("deny"), text)
        self.app = self.button("Ask me in the app", "#4d463c", lambda: self.answer("none"), text)
        self.button("History", "#4d463c", self.history, text)
        self.why = tk.Frame(page, bg=self.BG)
        self.why.pack(side="bottom", fill="x", pady=(12, 0))
        tk.Label(self.why, text="Reason for a No (you can leave it empty)", font=small, bg=self.BG, fg=self.SOFT, anchor="w").pack(fill="x")
        self.reason = tk.Entry(self.why, font=text, bg=self.PAPER, fg=self.INK, relief="solid", bd=1, insertbackground=self.INK)
        self.reason.pack(fill="x", ipady=8)

        self.box = tk.Frame(page, bg=self.PAPER, highlightthickness=1, highlightbackground="#dccfb6")
        self.box.pack(fill="both", expand=True)
        bar = tk.Scrollbar(self.box)
        bar.pack(side="right", fill="y")
        self.command = tk.Text(self.box, font=(code, 12), bg=self.PAPER, fg=self.INK, wrap="char", relief="flat", padx=12, pady=10,
                               yscrollcommand=bar.set, takefocus=0, spacing1=3, height=6)
        bar.config(command=self.command.yview)
        self.command.pack(fill="both", expand=True)
        root.protocol("WM_DELETE_WINDOW", self.close)
        self.draw()
        self.tick()

    def button(self, label, color, action, face):
        b = self.tk.Button(self.buttons, text=label, font=(*face, "bold"), bg=color, fg="white", activebackground=color, activeforeground="white",
                           disabledforeground="#d8d0c4", relief="flat", padx=14, pady=12, command=action, cursor="hand2", takefocus=1)
        b.pack(side="left", padx=(0, 12))
        return b

    def history(self):
        win = self.tk.Toplevel(self.root)
        win.title("Last 50 answers")
        text = self.tk.Text(win, wrap="char", padx=16, pady=16, font=self.info.cget("font"))
        text.pack(fill="both", expand=True)
        for item in reversed(history()):
            text.insert("end", "{time}   {app}   {answer}   {reason}\n{folder}\n{command}\n\n".format(**item))
        text.config(state="disabled")

    def press(self, event):
        self.pressed = self.shown if self.allow["state"] == "normal" else None
        return "break"

    def release(self, event):
        if (self.shown and self.pressed is self.shown and self.allow["state"] == "normal"
                and 0 <= event.x < self.allow.winfo_width() and 0 <= event.y < self.allow.winfo_height()):
            if self.shown.red and not self.confirming:
                self.confirming = True
                self.allow.config(state="disabled", text="Confirm once")
                self.wake(self.shown)
            else:
                self.answer("allow")
        self.pressed = None
        return "break"

    def wake(self, card):
        self.root.after(800, lambda: self.shown is card and self.allow.config(state="normal"))

    def front(self):
        self.root.deiconify()
        self.root.lift()
        self.root.attributes("-topmost", True)
        self.root.after(1500, lambda: self.root.attributes("-topmost", False))

    def tick(self):
        if self.desk.focus.is_set():
            self.desk.focus.clear()
            self.front()
        while not self.desk.new.empty():
            self.cards.append(self.desk.new.get())
        self.cards = [c for c in self.cards if not c.done.is_set()]
        first = self.cards[0] if self.cards else None
        if first is not self.shown:
            self.draw(first)
        elif first:
            self.head(first)
        self.root.after(200, self.tick)

    def head(self, card):
        more = len(self.cards) - 1
        self.title.config(text=f"{APPS[card.app][0]} wants to run this" + (f"   ({more} more waiting)" if more else ""))
        left = max(0, int(card.until - time.monotonic()))
        extra = "" if card.readable else f"\nToo long to read here ({card.length:,} letters). Please decide in the app."
        hint = "\nIts own sandbox may still block this." if card.app == "agy" else ""
        self.info.config(text=f"{card.sentence}{hint}\n{card.tool} · {left} seconds left{extra}")

    def draw(self, card=None):
        self.shown = card
        self.confirming, self.pressed = False, None
        color = "#982827" if card and card.red else "#2f6b45"
        self.allow.config(text="Allow once", bg=color, activebackground=color)
        state = "normal" if card else "disabled"
        self.command.config(state="normal")
        self.command.delete("1.0", "end")
        self.reason.config(state="normal")
        self.reason.delete(0, "end")
        self.reason.config(state=state)
        for b in (self.no, self.app):
            b.config(state=state)
        self.allow.config(state="disabled")        # wakes up a moment later, so a click meant for something else does not count
        self.strip.config(bg=("#982827" if card.red else APPS[card.app][1]) if card else self.BG)
        if card:
            self.command.insert("1.0", f"Project  {card.folder or 'unknown'}\n\n" + card.command[:TOO_LONG] + ("" if card.readable else "\n\n[... the rest is not shown]"))
            self.head(card)
            if card.readable:
                self.wake(card)
            self.front()
        else:
            self.title.config(text="Nothing is waiting")
            self.info.config(text="Leave this window open. When Claude, Codex or Antigravity needs your OK, it shows up here.")
        self.command.config(state="disabled")

    def answer(self, what):
        card = self.shown
        if card and self.desk.decide(card, what, self.reason.get() if what == "deny" else ""):
            self.cards = [c for c in self.cards if c is not card]
            self.draw(self.cards[0] if self.cards else None)

    def close(self):
        self.desk.close(self.cards)
        time.sleep(.4)                             # so the waiting apps still get their "none"
        self.root.destroy()


def main():
    desk = Desk()
    try:
        server = make_server(desk)
    except OSError:
        print("Port 8770 is already in use. Is the OK box open already?")
        return 1
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print("The OK box is open. Close its window to stop.")
    Window(desk).root.mainloop()
    server.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
