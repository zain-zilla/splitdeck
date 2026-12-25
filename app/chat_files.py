"""Explicit, bounded project text for GPT Use tools. No directory discovery."""
import os
import re
import stat
from pathlib import Path

from app.protocol import contains_secret_material, is_secret_path

MAX_BYTES = 100 * 1024
TEXT_EXTENSIONS = {
    ".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".yaml", ".yml",
    ".html", ".css", ".js", ".ts", ".jsx", ".tsx", ".py", ".cs", ".sql",
}
TOKEN = re.compile(r'''"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s,;]+)''')


def _names(message: str) -> list[str]:
    names = []
    for match in TOKEN.finditer(message):
        name = match.group(match.lastindex)
        if match.lastindex == 4:
            name = name.rstrip(".?!").strip("()")
        if "://" in name or not re.search(r"\.[a-zA-Z_][a-zA-Z0-9_+-]*$", name):
            continue
        if name not in names:
            names.append(name)
    if len(names) > 3:
        raise ValueError("maximum 3 files per message")
    return names


def collect_files(folder: Path, message: str) -> dict[str, str]:
    names = _names(message)
    if not names:
        return {}
    root = folder.resolve(strict=True)
    is_reserved = getattr(os.path, "isreserved", lambda _: False)
    files = {}
    for name in names:
        if is_secret_path(name) or contains_secret_material(name):
            raise ValueError("secret check failed on a file name")
        path = Path(name)
        if (".." in path.parts or name.startswith(("\\\\", "//")) or
                any(c in name[len(path.drive):] for c in ':*?<>|"') or
                (path.anchor and not path.is_absolute()) or
                any(is_reserved(part) for part in path.parts if part != path.anchor)):
            raise ValueError("invalid file path")
        if path.suffix.lower() not in TEXT_EXTENSIONS:
            raise ValueError("only supported text files can be shared")
        candidate = root / path
        if not candidate.is_relative_to(root):
            raise ValueError("path outside project")
        relative = candidate.relative_to(root)
        current = root
        try:
            for part in relative.parts:
                current /= part
                info = current.lstat()
                if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise ValueError("linked path refused")
            real = candidate.resolve(strict=True)
            if not real.is_relative_to(root) or is_secret_path(str(real)):
                raise ValueError("unsafe path or secret file")
            info = real.stat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("only regular unlinked files can be shared")
            with real.open("rb") as stream:
                opened = os.fstat(stream.fileno())
                if not os.path.samestat(info, opened) or opened.st_nlink != 1:
                    raise ValueError("file changed during check")
                data = stream.read(MAX_BYTES + 1)
        except OSError:
            raise ValueError("file missing or inaccessible") from None
        if len(data) > MAX_BYTES:
            raise ValueError("file exceeds 100 KB (no partial files sent)")
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            raise ValueError("only UTF-8 text files can be shared") from None
        if any(ord(ch) < 32 and ch not in "\r\n\t" for ch in text):
            raise ValueError("binary data is not text")
        if contains_secret_material(text):
            raise ValueError("secret check failed on file contents")
        files[relative.as_posix()] = text
    return files
