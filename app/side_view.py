"""Read-only project previews. Active content always travels with the sandbox policy."""
import codecs
import difflib
import os
import re
import stat
from pathlib import Path

from fastapi import HTTPException, Response

from app.chat_files import TEXT_EXTENSIONS
from app.code_room import _is_env_or_secret_name, _is_within_real
from app.protocol import contains_secret_material

MB = 1024 * 1024
CSP = ("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
       "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; "
       "connect-src 'none'; form-action 'none'; base-uri 'none'")
HEADERS = {"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
           "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin"}
PAGES = {".html", ".htm", ".svg"}
TEXT = TEXT_EXTENSIONS | PAGES | {".markdown", ".rs", ".go", ".c", ".cpp", ".h", ".java",
                                 ".rb", ".sh", ".ps1", ".toml", ".log", ".ini", ".vue", ".kt"}
BINARY = {".png": ("image/png", b"\x89PNG\r\n\x1a\n"), ".gif": ("image/gif", b"GIF8"),
          ".jpg": ("image/jpeg", b"\xff\xd8\xff"), ".webp": ("image/webp", b"RIFF"),
          ".pdf": ("application/pdf", b"%PDF-")}
BINARY[".jpeg"] = BINARY[".jpg"]
PRIVATE = re.compile(r"(?:^|[-_. ])(?:keys?|api[-_]?keys?|passwords?|tokens?|id_rsa|id_ed25519|"
                     r"db|sqlite3?|pem|pfx|p12|env)(?:[-_. ]|$)", re.I)


CODE = TEXT_EXTENSIONS - {".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".yaml", ".yml"}


def private_name(part):
    """keys.js or db.py is ordinary code. What is inside is checked anyway."""
    return bool(PRIVATE.search(part)) and not (Path(part).suffix.lower() in CODE and "env" not in part.lower())


def read_project_file(folder, name):
    """Match chat_files' link, handle identity and content checks with preview limits."""
    parts = name.replace("\\", "/").split("/")
    suffix = Path(name).suffix.lower()
    if (not folder or suffix not in TEXT and suffix not in BINARY
            or _is_env_or_secret_name(name) or contains_secret_material(name)
            or re.search(r'[:*?<>|"\x00-\x1f]', name)
            or any(not part or part.startswith(".") or part.endswith((" ", "."))
                   or private_name(part) or getattr(os.path, "isreserved", lambda p: False)(part)
                   for part in parts)):
        raise ValueError("Unavailable file")
    root = path = Path(folder).resolve(strict=True)
    for part in parts:
        path /= part
        info = path.lstat()
        flags = getattr(info, "st_file_attributes", 0)
        if stat.S_ISLNK(info.st_mode) or flags & (stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_HIDDEN):
            raise ValueError("Hidden or linked file")
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 20 * MB
            or not _is_within_real(path, root) or _is_env_or_secret_name(str(path.resolve(strict=True)))):
        raise ValueError("Unsafe or oversized file")
    limit = 20 * MB if suffix in BINARY else MB
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if not os.path.samestat(info, opened) or opened.st_nlink != 1 or opened.st_size > 20 * MB:
            raise ValueError("Changed file")
        data = stream.read(limit + 1)
    if suffix in BINARY:
        mime, magic = BINARY[suffix]
        if (not data.startswith(magic) or len(data) > limit
                or suffix == ".webp" and data[8:12] != b"WEBP"
                or suffix == ".gif" and data[:6] not in (b"GIF87a", b"GIF89a")):
            raise ValueError("Wrong file type")
        return mime, data, False
    cut = len(data) > MB
    text = codecs.getincrementaldecoder("utf-8-sig")().decode(data[:MB], final=not cut)
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", text) or contains_secret_material(text):
        raise ValueError("Unsafe text")
    mime = "image/svg+xml" if suffix == ".svg" else "text/html" if suffix in PAGES else "text/plain"
    return mime, text, cut


def preview(mime, data, cut=False):
    headers = {**HEADERS, "X-Preview-Cut": str(int(cut))}
    if mime in ("text/html", "image/svg+xml"):
        headers["Content-Security-Policy"] = CSP
    return Response(data, media_type=mime, headers=headers)


def snapshot(folder, manifest):
    # Bound the extra memory used while an AI works. Never copy project binaries.
    before = {}
    remaining = 12 * MB
    for name in manifest:
        if remaining <= 0:
            break
        if Path(name).suffix.lower() not in TEXT:
            continue
        try:
            _, text, cut = read_project_file(folder, name)
        except (OSError, ValueError, RuntimeError):
            continue
        before[name] = text, cut
        remaining -= len(text.encode()) + 128
    return before


def difference(old, new):
    a, b = [s + "\n" for s in old.splitlines()], [s + "\n" for s in new.splitlines()]
    # Avoid quadratic matching on generated files.
    if max(len(a), len(b)) > 4000:
        return "".join("- " + line for line in a) + "\n" + "".join("+ " + line for line in b)
    return "".join(difflib.unified_diff(a, b, "Before", "After", n=3))


class SideView:
    def __init__(self, app, store, require_project):
        self.store = store
        with store.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS side_changes (
                id INTEGER PRIMARY KEY, project INTEGER REFERENCES projects(id) ON DELETE CASCADE,
                message INTEGER, question INTEGER, agent TEXT, name TEXT, patch TEXT, note TEXT)""")

        @app.get("/api/projects/{project_id}/side/file")
        def file(project_id: int, name: str):
            project = require_project(project_id)
            try:
                return preview(*read_project_file(project["folder"], name))
            except (OSError, ValueError, RuntimeError):
                raise HTTPException(404, "Missing, private, unsupported or over 20 MB.") from None

        @app.get("/api/projects/{project_id}/side/page/{message_id}/{index}")
        def page(project_id: int, message_id: int, index: int):
            with store.connect() as db:
                row = db.execute("""SELECT content FROM messages WHERE project_id=? AND id=?
                    AND sender IN ('claude','gemini','gpt')""", (project_id, message_id)).fetchone()
            raw = row["content"] if row else ""
            blocks = re.findall(r"\x60{3}(html|svg)\s*\n([\s\S]*?)\x60{3}", raw, re.I)
            if not blocks and re.match(r"\s*<(?:!doctype html|html|svg)\b", raw, re.I):
                blocks = [("html", raw)]
            if not 0 <= index < len(blocks):
                raise HTTPException(404, "No page in that answer.")
            ext, text = blocks[index]
            if contains_secret_material(text) or len(text.encode()) > MB:
                raise HTTPException(403, "Private or oversized page.")
            return preview("image/svg+xml" if ext.lower() == "svg" else "text/html", text)

        @app.get("/api/projects/{project_id}/side/change/{change_id}")
        def change(project_id: int, change_id: int, plain: bool = False):
            with store.connect() as db:
                row = db.execute("SELECT patch,note FROM side_changes WHERE project=? AND id=?",
                                 (project_id, change_id)).fetchone()
            if not row:
                raise HTTPException(404, "Change expired.")
            if plain:
                return preview("text/plain", row["patch"] or "")
            return dict(row)

    def entries(self, pid):
        with self.store.connect() as db:
            return [dict(row) for row in db.execute(
                "SELECT id,message,question,agent,name FROM side_changes WHERE project=? ORDER BY id", (pid,))]

    def record(self, project, result, before, original, changed, deleted):
        pid = project["id"]
        msg = result["message"]
        rows = []
        for name in reversed(changed + deleted):
            if len(rows) == 10:
                break
            old, cut = before.get(name, ("", False))
            note = ""
            if name in deleted:
                if name not in before:
                    continue
                new, note = "", "Deleted"
            else:
                try:
                    _, new, clipped = read_project_file(project["folder"], name)
                except (OSError, ValueError, RuntimeError):
                    continue
                cut |= clipped
            patch = difference(old, new) if isinstance(new, str) else None
            if name in original and name not in before and patch is not None:
                note = "Before unavailable. Showing current file."
                patch = None
            if cut:
                note += " Showing the first 1 MB."
            rows.append((pid, msg["id"], msg["sender"], name, patch, note))
        with self.store.connect() as db:
            db.executemany("""INSERT INTO side_changes(project,message,agent,name,patch,note,question)
                VALUES (?,?,?,?,?,?,(SELECT max(id) FROM messages WHERE project_id=? AND sender='zilla' AND id<?))""",
                           [(*row, pid, msg["id"]) for row in reversed(rows)])
            db.execute("""DELETE FROM side_changes WHERE project=? AND id NOT IN
                (SELECT id FROM side_changes WHERE project=? ORDER BY id DESC LIMIT 10)""", (pid, pid))
