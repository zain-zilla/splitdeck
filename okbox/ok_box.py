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
DEFAULT = rf"""(?:os\.)?(?:getenv|environ\.get)\(\s*["']{FIELD}\s*,\s*"""
PREFIX = rf"(?:{ASSIGN}|{COMPARE}|{DEFAULT})"
# In code also: config["password"] = , password: str | None = , password := and password +=
ANNOTATION = r"""(?:\s*:\s*[\w.|\[\] ]+?)?"""
CODE_FIELD = FIELD.replace("""["']?)""", r"""(?:\\?["'])?)""")   # also \"password\": in a text
CODE_PREFIX = re.compile(rf"""(?:{DEFAULT}|{COMPARE}|{CODE_FIELD}(?:[ \t]*\])?{ANNOTATION}[ \t]*(?:(?::|\+|\|\||\?\?)?=(?![=>])|:)[ \t]*)""")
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


UNCLEAR = "Cannot separate a secret from code. Move the value out of the source before review."
JOINING = "and or not if else in is return await yield assert case typeof new".split()
SEVERAL = re.compile(rf"[+-]?\s*(?=[^=]*,)(?=[^=]*{FIELD}\s*[,=])[\w., ]+=(?![=>])")   # user, password = "a", "b"
WRAPPER = re.compile(r"(?:str|bytes|join|\w*Secret\w*|(?:.*\.)?(?:\w*decode|fromhex))$")    # str("...") is still the value itself
NUMBER_FORMAT = re.compile(r"[<>=^]?[+ -]?#?0?\d{0,3}[,_]?(?:\.\d{1,2})?[bcdeEfFgGnosxX%]?")
OPENING = re.compile(r"""(?:(?<!\w)(\w+)|)(\"{3}|'{3}|"|')""")
SPACE = re.compile(r"\s*")
TOKEN = re.compile(r"[^\W\d][\w.]*|=>|[=!<>]=+|\S")


def find_texts(line):
    """Every quoted text in one line of code: (start, first letter, end of the words, end, letters before the quote)."""
    found, i = [], 0
    while match := OPENING.search(line, i):
        word, quote = match[1] or "", match[2]
        i = match.end()
        letters = word if re.fullmatch(r"(?i)[rbuft]{1,2}", word) else ""
        if quote == "'" and word and not letters and word not in JOINING:
            continue                                            # don't, the players' room
        while i < len(line) and not line.startswith(quote, i):
            i += 2 if line[i] == "\\" else 1
        stop, i = min(i, len(line)), i + len(quote)
        found.append((match.start(2) - len(letters), match.end(), stop, i if stop < len(line) else None, letters))
    return found


def show_computed(words, hole=r"\{"):
    """f"abc{call()}" is mostly code: hide the fixed words, show what is computed."""
    parts = re.split(rf"({hole}[^{{}}]*\}})", words)
    if any("{" in p or "}" in p for p in parts[::2]) or any("'" in p or '"' in p for p in parts[1::2]):
        raise ValueError(UNCLEAR)
    parts[::2] = ["[hidden]" if p else "" for p in parts[::2]]
    for n in range(1, len(parts), 2 if hole == r"\{" else len(parts)):
        depth = 0
        for i, letter in enumerate(parts[n]):                   # {day:words} prints the words after the colon
            depth += (letter in "([") - (letter in ")]")
            if letter == ":" and not depth and not NUMBER_FORMAT.fullmatch(parts[n][i + 1:-1]):
                parts[n] = parts[n][:i + 1] + "[hidden]}"
                break
    return "".join(parts)


def hide_code_line(line, before=None):
    """Mask literal credentials without concealing executable expressions.

    `before` is what the line above left open. A value can stand on the next line, in brackets.
    Returns the line and what it leaves open itself.
    """
    texts = find_texts(line)
    starts = {t[0]: t for t in texts}
    broken = any(t[3] is None for t in texts)
    hide, left_open = {}, None                                  # (from, to) -> shown instead
    read = set()                                                # places that already belong to a value

    def mask(text):
        start, first, stop, end, letters = text
        if end is None:
            raise ValueError(UNCLEAR)
        shown = show_computed(line[first:stop]) if "f" in letters.lower() or "t" in letters.lower() else None
        hide[start, end] = letters + ("[hidden]" if shown is None else line[start + len(letters):first] + shown + line[stop:end])

    def value(i, stack, whole, joined=False):
        """Read the value that starts at i. Texts in a call or an index are code, the others are the value.

        whole: up to the end of the statement (a or "b"). Otherwise only the first part of it.
        joined: the line above ended with a text, so only a text directly here belongs to it.
        """
        last, compared = "", False
        while True:
            i = SPACE.match(line, i).end()
            if whole and not any(stack):
                read.add(i)
            if i >= len(line):
                if stack or not last or last in ("text", "\\", "+", "%", "or", "else", "?"):
                    return stack, whole, last == "text" and not stack
                return None
            if i in starts:
                if not compared and not any(stack):
                    mask(starts[i])
                elif starts[i][3] is None:
                    raise ValueError(UNCLEAR)
                i, last, compared, joined = starts[i][3], "text", False, False
                continue
            if line[i] == "#" or line.startswith("//", i):
                i = len(line)                                   # a comment, the value can still come on the next line
                continue
            if joined or line[i] == ";" or line[i] == "," and not stack:
                return None
            if line[i] == "`" and not compared and not any(stack):
                stop = line.find("`", i + 1)
                if stop < 0:
                    return None                                 # known limit: a long JavaScript text over several lines
                try:
                    hide[i, stop + 1] = "`" + show_computed(line[i + 1:stop], r"\$\{") + "`"
                except ValueError:
                    return None                                 # known limit: a JavaScript text inside another one
                i, last = stop + 1, "text"
                continue
            token = TOKEN.match(line, i).group()
            if token in "([{":
                call = last in (")", "]", "text") or bool(re.match(r"\w", last)) and last not in JOINING and not WRAPPER.match(last)
                stack = stack + [call or any(stack)]
                last = ""
            elif token in ")]}":
                if not stack:
                    return None
                stack, last = stack[:-1], ")"
            elif token in ("lambda", "=>") or not whole and not stack and token not in ("+", "%") and not WRAPPER.match(token):
                return None
            else:
                compared = token in ("in", "is", "<", ">") or token[0] in "=!<>" and len(token) > 1
                last = token
            i += len(token)

    if before:
        left_open = value(re.match(r"[+-]?", line).end(), *before)
    for match in CODE_PREFIX.finditer(line):
        at = match.end()
        around = next((t for t in texts if t[1] <= at <= t[2]), None)
        if not around:
            if SPACE.match(line, at).end() not in read:
                left_open = value(at, [], match.group().rstrip()[-1] in "=," and not re.search(r"[=!]==?\s*$", match.group()))
        elif at == around[2]:                                   # the quote here closes a text such as "secret:"
            if broken and around[3]:
                raise ValueError(UNCLEAR)
            after = around[3] and re.compile(r"\s*\+?\s*").match(line, around[3]).end()
            if after in starts:                                 # "secret:" + "the value"
                mask(starts[after])
        elif quote := re.match(r"""\\?["']""", line[at:around[2]]):   # "login --password='...'"
            inner = line[around[1]:around[2]]
            inner = find_texts(re.sub(r"""\\(["'])""", r" \1", inner))
            here = at + quote.end() - 1 - around[1]
            if any(t[2] == here for t in inner):
                continue                                        # it closes a text inside a text
            stop = next((t[3] for t in inner if t[1] == here + 1 and t[3]), around[2] - around[1]) + around[1]
            words = "[hidden]"
            if "f" in around[4].lower():
                try:
                    words = show_computed(line[at:stop])
                except ValueError:
                    pass
            hide[at, stop] = words
    if several := SEVERAL.match(line):
        value(several.end(), [False], True)
    done, shown = 0, ""
    for (start, end), words in sorted(hide.items()):
        if start >= done:
            shown, done = shown + line[done:start] + words, end
    line = shown + line[done:]
    # An unfinished call could instead be a bare password containing '('.
    if re.search(ASSIGN + r"[\w.]+\([^)\s]+$", line):
        raise ValueError(UNCLEAR)
    return hide_common(ENV_VALUE.sub(r"\1[hidden]", line)), left_open


def hide_code_values(text):
    lines, left_open = [], None
    for line in text.split("\n"):
        if re.match(r"(?:=== |@@ |diff --git )", line):
            left_open = None
        line, left_open = hide_code_line(line, left_open)
        lines.append(line)
    return "\n".join(lines)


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
