"""Sources: my notes in the vault, as a wall of pictures and a list. A source is information, never an order.

Nothing in here talks to the internet and nothing is deleted. A question about a source goes out
through shared files, so the rules there hold: no web search and no project files with it."""
import os
import re
import secrets
import threading
import time
import unicodedata
from datetime import date
from pathlib import Path
from urllib.parse import unquote, urlsplit

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.chat_files import MAX_BYTES as MAX_TEXT
from app.code_room import DEFAULT_VAULT_ROOT, _is_within_real, is_local_127_host, require_code_room_request
from app.protocol import contains_secret_material, is_secret_path
from app.shared_files import MAX_PICTURE, MAX_UPLOAD, TYPES, clean_name, look_inside

FOLDER, PICTURES, INDEX = "04 Sources", "attachments", "Sources index.md"
MAX_NOTE = 1024 * 1024
LIKE, WHY, TRY, TAGS, PICTURE = "What I like about it", "Why it is good", "Try in my work", "Tags", "Picture"
VIDEO = ("short", "video", "talk", "podcast", "workshop", "course", "insta")
ARTICLE = ("article", "research", "report", "post", "email", "howto", "note", "pdf", "linkedin", "link")
# Only for finding things, as long as I have not written tags myself.
TAG_WORDS = {
    "3d": r"3d|three\.js", "glass": r"glass|chrome", "type": r"letters?|typography|fonts?", "motion": r"movements?|animat\w+|motion",
    "icons": r"icons?", "pictures": r"wall of pictures|photos?|collage", "light": r"light|lights|glow|neon", "dark": r"dark|black",
    "texture": r"grain|dust|halftone|texture", "music": r"music|sound|samples|midi", "robot": r"robots?", "one colour": r"one \w+ accent|one accent",
}
_URL = re.compile(r"https?://[^\s<>\"'`)\]]+")
_EMBED = re.compile(r"!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]")


def slug(text: str, limit: int = 60) -> str:
    plain = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", plain)[:limit].strip("-") or "source"


def one_line(text: str, limit: int = 300) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]", " ", text or "")).strip()[:limit]


def plain(text: str) -> str:
    """[[note|words]] and [words](link) become words, for a line on a card."""
    text = re.sub(r"!?\[\[(?:[^\]|]*\\?\|)?([^\]]+)\]\]", r"\1", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    return one_line(re.sub(r"\*\*|`", "", text))


def web_link(raw: str) -> str:
    """Only an ordinary web address, otherwise nothing."""
    link = (raw or "").strip().strip("\"'").rstrip(".,;")
    try:
        site = urlsplit(link)
        good = site.scheme in ("http", "https") and site.hostname and not site.username and not site.password
    except ValueError:
        return ""
    return link if good and not re.search(r"[\s<>\"]", link) else ""


def day(text: str) -> str:
    """2026-12-28 or 28 Dec 2026, as people write it."""
    if m := re.match(r"\d{4}-\d\d-\d\d", text):
        return m[0]
    m = re.match(r"(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})", text)
    month = m and " jan feb mar apr may jun jul aug sep oct nov dec".find(" " + m[2].lower())
    return f"{m[3]}-{month // 4 + 1:02}-{int(m[1]):02}" if m and month >= 0 else ""


def clean_tags(raw) -> list[str]:
    words = raw if isinstance(raw, list) else re.split(r"[,\n]", raw or "")
    tags = (re.sub(r"[^\w \-]", "", str(w).lower()).strip()[:24] for w in words)
    return list(dict.fromkeys(t for t in tags if t))[:8]


def split_front(lines: list[str]) -> tuple[dict, int]:
    """(simple head values, first line after the head)"""
    if not lines or lines[0].strip() != "---":
        return {}, 0
    head, key = {}, ""
    for i, line in enumerate(lines[1:], 1):
        if line.strip() == "---":
            return head, i + 1
        if m := re.match(r"([A-Za-z_]+):\s*(.*?)\s*$", line):
            key, value = m[1].lower(), m[2]
            head[key] = value.strip("[]") if key == "tags" else value.strip("\"'")
        elif (m := re.match(r"\s*-\s+(.+?)\s*$", line)) and key == "tags":
            head["tags"] = head["tags"] + "," + m[1]
    return {}, 0


def labelled(lines: list[str], label: str) -> str:
    for line in lines:
        if m := re.match(rf"\s*(?:[-*]\s+)?\*\*{re.escape(label)}:?\*\*:?\s*(.*?)\s*$", line, re.I):
            return m[1]
    return ""


def first_words(lines: list[str]) -> str:
    """The one line on a card: the short summary of the note, or its first point."""
    for label in ("One line", "Verdict", "Key points"):
        if text := plain(labelled(lines, label)):
            return text[0].upper() + text[1:]
    for line in lines:
        text = line.strip()
        if re.match(r"[-*]\s+(?!\[[ x]\])", text) and not re.match(r"[-*]\s+\*\*(Tags|Picture):", text):
            return plain(text[2:])
    return next((plain(t) for t in lines if t.strip() and not re.match(r"\s*(#|---|\*\*|!\[|>|\||```)", t)), "")


class Sources:
    def __init__(self, vault: Path | str | None = None):
        self.vault = Path(vault or DEFAULT_VAULT_ROOT)
        self.root = self.vault / FOLDER
        self.lock = threading.RLock()
        self.cache: dict[str, tuple] = {}
        self.last = (0.0, [], 0)                # the last look at the folder, for typing
        self.fresh: dict[str, dict] = {}        # saved since the start, only these can be taken back

    # Reading

    def ready(self) -> bool:
        return self.root.is_dir() and not self.root.is_symlink() and _is_within_real(self.root, Path(os.path.realpath(self.vault)))

    def _read(self, path: Path) -> str:
        with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
            return f.read()

    def _notes(self) -> list[Path]:
        if not self.ready():
            return []
        real = Path(os.path.realpath(self.root))
        return [p for p in sorted(self.root.glob("*.md")) if p.name != INDEX and not p.name.startswith(".")
                and p.is_file() and not p.is_symlink() and _is_within_real(p, real) and not is_secret_path(p.name)]

    def _all(self) -> tuple[list[dict], int]:
        items, hidden, seen = [], 0, set()
        with self.lock:
            for path in self._notes():
                try:
                    info = path.stat()
                    stamp = (info.st_mtime_ns, info.st_size)
                    seen.add(path.name)
                    if self.cache.get(path.name, (None,))[0] != stamp:
                        text = self._read(path) if info.st_size <= MAX_NOTE else None
                        bad = text is None or contains_secret_material(text)
                        self.cache[path.name] = (stamp, None if bad else self._parse(path, text, info.st_mtime))
                except OSError:
                    continue
                found = self.cache[path.name][1]
                hidden += found is None
                items += found or []
            for gone in set(self.cache) - seen:
                del self.cache[gone]
            self.last = (time.monotonic(), items, hidden)
        return items, hidden

    def _parse(self, path: Path, text: str, changed: float) -> list[dict]:
        lines = text.splitlines()
        head, start = split_front(lines)
        body = lines[start:]
        at = next((i for i, line in enumerate(body) if line.startswith("# ")), None)
        title = plain(body[at][2:]) if at is not None else head.get("title") or path.stem
        prefix = path.stem.split("-")[0].lower().rstrip("s")
        added = next((d for k in ("added", "date", "saved") if (d := day(head.get(k, "")))), "") or day(labelled(body[:12], "Added"))
        link = web_link(head.get("link") or head.get("url") or "")
        if not link and (m := _URL.search("\n".join(body[:12]))):
            link = web_link(m[0])
        wall = head.get("kind", "").lower().startswith("inspiration") or prefix == "inspiration"
        host = (urlsplit(link).hostname or "").removeprefix("www.") if link else ""
        kinds = [k for k, yes in (("video", prefix in VIDEO), ("article", prefix in ARTICLE), ("repo", prefix == "repo" or host == "github.com")) if yes]
        base = {"note": path.name, "shelf": "inspiration" if wall else "learn", "kinds": kinds,
                "added": added or date.fromtimestamp(changed).isoformat(), "changed": changed}
        sections = self._sections(lines, start) if wall else []
        if not sections:
            return [{**base, "id": path.stem, "title": title, **self._details(body, head, link, wall), "span": (start, len(lines))}]
        picks = labelled(body, "My picks") or next((plain(x) for x in body if re.match(r"\s*[-*]\s+\*\*My picks", x)), "")
        out = plain(labelled(body, "Left out"))
        items, used = [], set()
        for name, first, last in sections:
            key = f"{path.stem}#{slug(name)}"
            if key in used or out.lower().startswith(name.lower()):      # I said no to this one
                continue
            used.add(key)
            part = lines[first:last]
            m = re.search(r"\]\((https?://[^)\s]+)\)", "\n".join(part))
            item = {**base, "id": key, "title": name, **self._details(part[1:], {}, web_link(m[1]) if m else "", True), "span": (first, last)}
            if name.split(",")[0].lower() in picks.lower():
                item["tags"] = ["my pick", *item["tags"]][:8]
            items.append(item)
        return items

    @staticmethod
    def _sections(lines: list[str], start: int) -> list[tuple[str, int, int]]:
        """Each "## 1. Name" of a collection is a picture of its own."""
        marks = [i for i in range(start, len(lines)) if lines[i].startswith("## ")] + [len(lines)]
        return [(plain(m[1]), a, b) for a, b in zip(marks, marks[1:]) if (m := re.match(r"##\s+\d+\.\s+(.+)", lines[a]))]

    @staticmethod
    def _details(lines: list[str], head: dict, link: str, wall: bool) -> dict:
        text = "\n".join(lines)
        own = clean_tags(head.get("tags") or labelled(lines, TAGS))
        why = labelled(lines, WHY) or text
        guess = [t for t, words in TAG_WORDS.items() if re.search(rf"\b(?:{words})\b", why, re.I)][:5] if wall and not own else []
        files = [m.strip() for m in _EMBED.findall(text)]
        by = next((m[1] for x in lines[:4] if (m := re.match(r"By (.+?)(?:\s+·|$)", x))), "")
        return {"link": link, "by": plain(by), "tags": own or guess, "own_tags": bool(own), "like": plain(labelled(lines, LIKE)),
                "line": plain(labelled(lines, WHY)) or first_words(lines),
                "picture": next((f for f in files if Path(f).suffix.lower() in (".png", ".jpg", ".jpeg", ".gif", ".webp")), ""),
                "pdf": next((f for f in files if f.lower().endswith(".pdf")), ""), "words": text.lower()}

    def public(self, item: dict) -> dict:
        shown = {k: item[k] for k in ("id", "title", "shelf", "kinds", "added", "link", "by", "tags", "own_tags", "like", "line")}
        picture = self._attachment(item["picture"])
        return {**shown, "picture": str(picture.stat().st_mtime_ns) if picture else "", "pdf": bool(self._attachment(item["pdf"])),
                "undo": item["note"] in self.fresh, "part": "#" in item["id"]}

    def search(self, words: str = "") -> dict:
        """Every word must be in the source. A hit in the name or a tag comes before one in the text."""
        wanted = words.lower().split()[:10]
        when, items, hidden = self.last
        if not wanted or time.monotonic() - when > 20:      # not the whole folder again for every letter
            items, hidden = self._all()
        ranked = []
        for item in items:
            title, extra = item["title"].lower(), " ".join([*item["tags"], item["by"], item["like"], item["line"]]).lower()
            points = [3 if w in title else 2 if w in extra else 1 if w in item["words"] or w in item["link"].lower() else 0 for w in wanted]
            if all(points):
                ranked.append((sum(points), item))
        # The newest first. A collection keeps its own order, because sorting never swaps equals.
        ranked.sort(key=lambda r: (r[0], r[1]["added"], r[1]["changed"]), reverse=True)
        return {"ready": self.ready(), "folder": str(self.root), "hidden": hidden, "items": [self.public(item) for _, item in ranked]}

    def get(self, item_id: str) -> dict:
        item = next((i for i in self._all()[0] if i["id"] == item_id), None)
        if not item:
            raise HTTPException(404, "This source is not here any more.")
        return item

    def text(self, item: dict) -> str:
        return "\n".join(self._read(self.root / item["note"]).splitlines()[slice(*item["span"])]).strip()

    def _attachment(self, name: str) -> Path | None:
        """A picture or PDF that a note shows. It has to be inside the sources folder and be what it says."""
        if not name or ".." in re.split(r"[\\/]", name) or re.search(r'[:*?"<>|\x00-\x1f]', name) or name.startswith(("/", "\\")):
            return None
        real = Path(os.path.realpath(self.root))
        for path in (self.root / name, self.root / PICTURES / name):
            if path.is_file() and not path.is_symlink() and _is_within_real(path, real) and not is_secret_path(path.name):
                return path
        return None

    def attachment(self, item: dict, which: str) -> tuple[Path, str]:
        path = self._attachment(item[which])
        if path and path.stat().st_size <= MAX_UPLOAD:
            with open(path, "rb") as f:
                kind, end = look_inside(path.name, f.read(16))
            if kind == which:
                return path, TYPES[end]
        raise HTTPException(404, "There is no picture here." if which == "picture" else "There is no PDF here.")

    # Writing

    def _need_folder(self) -> None:
        if not self.ready():
            raise HTTPException(409, f"I cannot find the folder {self.root}. Nothing was saved.")

    @staticmethod
    def _write(path: Path, data: bytes) -> None:
        """All or nothing: a power cut never leaves half a note."""
        temp = path.with_name(f".{secrets.token_hex(6)}.tmp")
        try:
            temp.write_bytes(data)
            os.replace(temp, path)
        except PermissionError:
            raise HTTPException(409, "Windows does not let me write this file right now. Please try again in a moment.") from None
        finally:
            temp.unlink(missing_ok=True)

    def _free(self, folder: Path, stem: str, end: str) -> Path:
        for n in range(1, 1000):
            path = folder / f"{stem}{'' if n == 1 else f'-{n}'}{end}"
            if not path.exists():
                return path
        raise HTTPException(409, "There are too many sources with this name.")

    def _attach(self, stem: str, data: bytes, end: str) -> str:
        folder = self.root / PICTURES
        folder.mkdir(exist_ok=True)
        if folder.is_symlink() or not _is_within_real(folder, Path(os.path.realpath(self.root))):
            raise HTTPException(403, "The attachments folder leads out of the vault. Nothing was saved.")
        path = self._free(folder, stem, end)
        self._write(path, data)
        return f"{PICTURES}/{path.name}"

    def _index_line(self, line: str, remove: bool = False) -> None:
        """One line at the end of the index, like the ones that are already there. No index, no line."""
        path = self.root / INDEX
        if not path.is_file() or path.is_symlink():
            return
        raw = path.read_bytes()
        end = b"\r\n" if b"\r\n" in raw else b"\n"
        entry = line.encode() + end
        if remove:
            new = raw.replace(entry, b"", 1)
        else:
            new = raw + (b"" if not raw or raw.endswith(b"\n") else end) + entry
        if new != raw:
            self._write(path, new)

    def _save(self, prefix: str, shelf: str, title: str, *, link="", like="", body="", file: tuple[bytes, str] | None = None) -> dict:
        today = date.today()
        wall = shelf == "inspiration"
        title = one_line(title, 120).lstrip("# ") or "Source"
        path = self._free(self.root, f"{'inspiration' if wall else prefix}-{slug(title)}", ".md")
        lines = ["---", "type: source", f"kind: {'inspiration' if wall else prefix}", f"added: {today.isoformat()}"]
        if link:
            lines.append(f"link: {link}")
        lines += ["---", f"# {title}", ""]
        attached = self._attach(path.stem, *file) if file else ""
        if attached:
            lines += [f"![[{attached}]]", ""]
        if wall or like:
            lines += [f"- **{LIKE}:** {like}", ""]
        if body:
            lines += [body, ""]
        self._write(path, "\n".join(lines).encode())
        entry = f"- [[{path.stem}]]: {title} ({today.day} {today:%b})"
        self.fresh[path.name] = {"file": attached, "entry": entry}
        self._index_line(entry)
        return self.public(next(i for i in self._all()[0] if i["note"] == path.name))

    def add_text(self, text: str, shelf: str) -> dict:
        text = text.replace("\r\n", "\n").replace("\0", "").strip()
        if not text:
            raise HTTPException(400, "There is nothing in the box yet.")
        if len(text.encode()) > MAX_TEXT:
            raise HTTPException(413, "This text is too long (100 KB at most).")
        if contains_secret_material(text):
            raise HTTPException(400, "There is a key or password in this text. It was not saved.")
        with self.lock:
            self._need_folder()
            links = [web_link(m) for m in _URL.findall(text)]
            rest = one_line(_URL.sub(" ", text), 400).strip(" -:|")
            if len(links) != 1 or not links[0] or len(rest) >= 300:      # a text that may have links in it
                first = next((x for x in text.split("\n") if x.strip()), "")
                name = plain(first.lstrip("#> -*"))
                return self._save("note", shelf, name if len(name) <= 90 else name[:80].rsplit(" ", 1)[0], body=text)
            link = links[0]
            if old := next((i for i in self._all()[0] if i["link"].rstrip("/") == link.rstrip("/")), None):
                return {**self.public(old), "already": True}
            site = urlsplit(link)
            host = (site.hostname or "").removeprefix("www.")
            parts = [p for p in unquote(site.path).split("/") if p]
            prefix = "short" if "/shorts/" in site.path else "video" if host in ("youtube.com", "youtu.be", "m.youtube.com", "vimeo.com") \
                else "repo" if host == "github.com" and len(parts) > 1 else "article"
            words = re.sub(r"[-_]+", " ", Path(parts[-1]).stem if parts else "").strip()
            name = "/".join(parts[:2]) if prefix == "repo" else words if len(words) > 12 and " " in words else ""
            wall = shelf == "inspiration"
            title = (rest if not wall and rest else name) or f"{host}, {date.today():%d %b}"
            return self._save(prefix, shelf, title, link=link, like=rest if wall else "")

    def add_file(self, raw_name: str, data: bytes, shelf: str) -> dict:
        name, kind, end = self._check_file(raw_name, data)
        with self.lock:
            self._need_folder()
            if kind == "text":
                return self._save("note", shelf, Path(name).stem, body=self._as_text(name, data))
            title = re.sub(r"(?<!\d)[-_]+|[-_]+(?!\d)", " ", Path(name).stem).strip()
            return self._save("pdf" if kind == "pdf" else "picture", shelf, title, file=(data, end))

    @staticmethod
    def _as_text(name: str, data: bytes) -> str:
        text = data.decode("utf-8-sig").replace("\r\n", "\n").strip()
        if Path(name).suffix.lower() in (".md", ".txt"):
            return re.sub(r"\A---\n.*?\n---\n", "", text, count=1, flags=re.S)
        fence = "`" * max(3, 1 + max((len(m) for m in re.findall(r"`+", text)), default=0))
        return f"{fence}{Path(name).suffix[1:].lower()}\n{text}\n{fence}"

    @staticmethod
    def _check_file(raw_name: str, data: bytes) -> tuple[str, str, str]:
        name = clean_name(raw_name)
        if not data:
            raise HTTPException(400, "This file is empty.")
        if is_secret_path(name) or contains_secret_material(name):
            raise HTTPException(400, "This looks like a file with keys or passwords. It was not saved.")
        kind, end = look_inside(name, data)
        if kind == "picture" and len(data) > MAX_PICTURE:
            raise HTTPException(413, "This picture is too big (5 MB at most).")
        if kind == "text" and len(data) > MAX_TEXT:
            raise HTTPException(413, "This text is too long (100 KB at most).")
        if kind == "text" and contains_secret_material(data.decode("utf-8-sig")):
            raise HTTPException(400, "There is a key or password in this file. It was not saved.")
        return name, kind, end

    def _edit(self, item_id: str, change) -> dict:
        """Changes single lines. Everything else in the note stays as it is, also its line endings."""
        with self.lock:
            item = self.get(item_id)
            path = self.root / item["note"]
            raw = path.read_bytes()
            try:
                lines = raw.decode("utf-8").splitlines(keepends=True)
            except UnicodeDecodeError:
                raise HTTPException(409, "This note is not plain UTF-8 text. Please change it in Obsidian.") from None
            fresh = next((i for i in self._parse(path, raw.decode("utf-8-sig"), 0) if i["id"] == item_id), None)
            if not fresh:
                raise HTTPException(409, "This note has just changed. Please open it again.")
            change(lines, *fresh["span"], "\r\n" if b"\r\n" in raw else "\n")
            self._write(path, "".join(lines).encode())
            return self.public(self.get(item_id))

    @staticmethod
    def _set_line(lines: list[str], start: int, end: int, nl: str, label: str, value: str) -> None:
        new = f"- **{label}:** {value}{nl}"
        for i in range(start, end):
            if re.match(rf"\s*(?:[-*]\s+)?\*\*{re.escape(label)}:?\*\*", lines[i], re.I):
                lines[i] = new
                return
        at = next((i + 1 for i in range(start, end) if re.match(r"#{1,2} ", lines[i])), start)
        while at < end and re.match(r"By |\s*$|!\[\[", lines[at]):
            at += 1
        if at and not lines[at - 1].endswith("\n"):
            lines[at - 1] += nl
        follows = at < end and re.match(r"\s*[-*] ", lines[at])
        lines.insert(at, new if follows else new + nl)

    def update(self, item_id: str, like: str | None, tags: str | None, title: str | None) -> dict:
        if any(contains_secret_material(x or "") for x in (like, tags, title)):
            raise HTTPException(400, "There is a key or password in this text. It was not saved.")

        name = one_line(title or "", 120).lstrip("# ")

        def change(lines, start, end, nl):
            if name and "#" not in item_id:
                for i in range(start, end):
                    if lines[i].startswith("# "):
                        lines[i] = "# " + name + nl
                        break
            if like is not None:
                size = len(lines)
                self._set_line(lines, start, end, nl, LIKE, one_line(like))
                end += len(lines) - size
            if tags is not None:
                own = clean_tags([t for t in clean_tags(tags) if t != "my pick"])
                if "#" not in item_id:                      # the head of the note may have tags already
                    for i in range(1, start):
                        if re.match(r"tags:", lines[i], re.I):
                            lines[i] = f"tags: [{', '.join(own)}]{nl}"
                            while re.match(r"\s*-\s+", lines[i + 1]):
                                del lines[i + 1]
                            return
                self._set_line(lines, start, end, nl, TAGS, ", ".join(own))
        return self._edit(item_id, change)

    def set_picture(self, item_id: str, raw_name: str, data: bytes) -> dict:
        _, kind, end = self._check_file(raw_name, data)
        if kind != "picture":
            raise HTTPException(415, "Please use a picture here.")
        with self.lock:
            item = self.get(item_id)
            name = self._attach(slug(item_id), data, end)

            def change(lines, start, stop, nl):
                old = f"![[{item['picture']}"
                for i in range(start, stop):
                    if item["picture"] and old in lines[i]:          # the old file stays in the folder
                        lines[i] = _EMBED.sub(lambda m: f"![[{name}]]" if m[1].strip() == item["picture"] else m[0], lines[i])
                        return
                self._set_line(lines, start, stop, nl, PICTURE, f"![[{name}]]")
            return self._edit(item_id, change)

    def undo(self, item_id: str) -> None:
        """Takes back what I just saved. It moves to _to_delete, nothing is deleted."""
        with self.lock:
            note = self.get(item_id)["note"]
            saved = self.fresh.get(note)
            if not saved:
                raise HTTPException(409, "Only a source that you just saved can be taken back here.")
            away = self.vault / "_to_delete"
            away.mkdir(exist_ok=True)
            if away.is_symlink() or not _is_within_real(away, Path(os.path.realpath(self.vault))):
                raise HTTPException(403, "The _to_delete folder leads out of the vault. Nothing was moved.")
            for path in (self.root / note, self._attachment(saved["file"])):
                if path and path.is_file():
                    os.replace(path, self._free(away, path.stem, path.suffix))
            self._index_line(saved["entry"], remove=True)
            del self.fresh[note]

    def for_ai(self, item: dict) -> list[tuple[str, bytes]]:
        """What travels with a question: my note as text, then its picture or PDF."""
        head = [f"Source: {item['title']}"] + ([f"Link: {item['link']}"] if item["link"] else [])
        data = ("\n".join(head) + "\n\n" + self.text(item)).encode()
        if len(data) > MAX_TEXT:
            cut = "\n\n[The rest of this note is too long and was left out.]"
            data = data[:MAX_TEXT - len(cut)].decode("utf-8", "ignore").encode() + cut.encode()
        name = slug(item["title"], 50)
        files = [(name + ".md", data)]
        for which in ("picture", "pdf"):
            if self._attachment(item[which]):
                path, _ = self.attachment(item, which)
                files.append((name + path.suffix.lower(), path.read_bytes()))
        return files


class NewText(BaseModel):
    text: str = Field(..., max_length=400_000)
    shelf: str = Field(default="learn", pattern="^(learn|inspiration)$")


class Change(BaseModel):
    id: str = Field(..., max_length=400)
    like: str | None = Field(default=None, max_length=2000)
    tags: str | None = Field(default=None, max_length=1000)
    title: str | None = Field(default=None, max_length=400)


class Pick(BaseModel):
    id: str = Field(..., max_length=400)


def register_source_routes(app, sources: Sources, shared, require_project, token: str) -> None:
    def own(request: Request) -> None:
        if not is_local_127_host(request):
            raise HTTPException(403, "Only on this laptop.")

    async def body_of(request: Request) -> bytes:
        data = bytearray()
        async for part in request.stream():
            data += part
            if len(data) > MAX_UPLOAD:
                raise HTTPException(413, "This file is too big (20 MB at most).")
        return bytes(data)

    @app.get("/api/sources")
    def list_sources(request: Request, q: str = ""):
        own(request)
        return sources.search(q[:200])

    @app.get("/api/sources/note")
    def show_note(request: Request, id: str):
        own(request)
        item = sources.get(id)
        return {"item": sources.public(item), "text": sources.text(item)}

    @app.get("/api/sources/{which}")
    def show_file(request: Request, which: str, id: str):
        own(request)
        if which not in ("picture", "pdf"):
            raise HTTPException(404, "Not found")
        path, mime = sources.attachment(sources.get(id), which)
        return FileResponse(path, media_type=mime, headers={"X-Content-Type-Options": "nosniff",
                            "Cache-Control": "private, max-age=3600", "Cross-Origin-Resource-Policy": "same-origin"})

    @app.post("/api/sources/text")
    def add_text(request: Request, body: NewText):
        require_code_room_request(request, token)
        return sources.add_text(body.text, body.shelf)

    @app.post("/api/sources/file")
    async def add_file(request: Request, shelf: str = "learn"):
        require_code_room_request(request, token)
        data = await body_of(request)
        return sources.add_file(request.headers.get("x-file-name", ""), data, "inspiration" if shelf == "inspiration" else "learn")

    @app.post("/api/sources/picture")
    async def add_picture(request: Request, id: str):
        require_code_room_request(request, token)
        data = await body_of(request)
        return sources.set_picture(id, request.headers.get("x-file-name", ""), data)

    @app.patch("/api/sources")
    def change(request: Request, body: Change):
        require_code_room_request(request, token)
        return sources.update(body.id, body.like, body.tags, body.title)

    @app.post("/api/sources/undo")
    def undo(request: Request, body: Pick):
        require_code_room_request(request, token)
        sources.undo(body.id)
        return {"ok": True}

    @app.post("/api/projects/{project_id}/source")
    def take_along(project_id: int, request: Request, body: Pick):
        """Copies the source to the shared files of this project. The question itself is an ordinary chat message."""
        require_code_room_request(request, token)
        require_project(project_id)
        return {"files": [shared.save(project_id, name, data) for name, data in sources.for_ai(sources.get(body.id))]}
