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


def _names(message: str) -> dict[str, bool]:
    """Map each candidate to whether quoting or a path makes it explicit."""
    names = {}
    for match in TOKEN.finditer(message):
        name = match.group(match.lastindex)
        quoted = match.lastindex != 4
        if not quoted:
            name = name.rstrip(".?!").strip("()")
        if "://" in name or name.lower().startswith("www."):
            continue
        if not re.search(r"\.[a-zA-Z_][a-zA-Z0-9_+-]*$", name):
            continue
        names[name] = names.get(name, False) or quoted or "/" in name or "\\" in name
    return names


def collect_files(folder: Path, message: str, *, missing: list[str] | None = None, limit: int = 3) -> dict[str, str]:
    names = _names(message)
    if not names:
        return {}
    root = folder.resolve(strict=True)
    is_reserved = getattr(os.path, "isreserved", lambda _: False)
    files = {}
    for name, strict in names.items():
        if is_secret_path(name) or contains_secret_material(name):
            raise ValueError("secret check failed on a file name")
        path = Path(name)
        if (".." in path.parts or name.startswith(("\\\\", "//")) or
                any(c in name[len(path.drive):] for c in ':*?<>|"') or
                (path.anchor and not path.is_absolute()) or
                any(is_reserved(part) for part in path.parts if part != path.anchor)):
            raise ValueError("invalid file path")
        candidate = root / path
        supported = path.suffix.lower() in TEXT_EXTENSIONS
        if not strict:
            # lstat keeps even broken links on the strict validation path.
            try:
                candidate.lstat()
            except FileNotFoundError:
                if supported and missing is not None:
                    missing.append(name)
                continue
        if not supported:
            raise ValueError("only supported text files can be shared")
        if len(files) >= limit:
            raise ValueError(f"maximum {limit} files per message")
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
        if limit == 6 and sum(len(s.encode()) for s in files.values()) + len(data) > 150 * 1024:
            raise ValueError("maximum 150 KB per message")
        files[relative.as_posix()] = text
    return files


def has_file_reference(message: str) -> bool:
    """True if the question names a file or gives an explicit quoted search term."""
    return bool(_names(message)) or bool(
        re.search(r'\b(?:search|find|look for)(?: for)?\s+"([^"\n]{2,100})"', message, re.I)
    )


def list_recent_text_files(folder: Path, limit: int = 12) -> list[str]:
    """Lists up to `limit` safe text files in `folder`, newest first. Never includes .env or secret files."""
    if not folder.is_dir():
        return []
    try:
        root = folder.resolve(strict=True)
    except OSError:
        return []
    skip_dirs = {"node_modules", "__pycache__", ".git", ".venv", "venv", ".pytest_cache"}
    found: list[tuple[int, str]] = []
    budget = 1000
    for directory, dirs, names in os.walk(root, followlinks=False):
        cur = Path(directory)
        kept_dirs: list[str] = []
        for d in dirs:
            if d.startswith(".") or d in skip_dirs:
                continue
            sub = cur / d
            try:
                info = sub.lstat()
                if stat.S_ISLNK(info.st_mode) or (getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)):
                    continue
            except OSError:
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for name in names:
            budget -= 1
            if budget < 0:
                break
            if name.startswith("."):
                continue
            full = cur / name
            try:
                rel = full.relative_to(root)
            except ValueError:
                continue
            rel_posix = rel.as_posix()
            if rel.suffix.lower() not in TEXT_EXTENSIONS:
                continue
            if is_secret_path(rel_posix) or contains_secret_material(rel_posix):
                continue
            try:
                linfo = full.lstat()
                if stat.S_ISLNK(linfo.st_mode) or (getattr(linfo, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)):
                    continue
                real = full.resolve(strict=True)
                if not real.is_relative_to(root) or is_secret_path(str(real)):
                    continue
                sinfo = real.stat()
                if not stat.S_ISREG(sinfo.st_mode) or sinfo.st_nlink != 1 or sinfo.st_size > MAX_BYTES:
                    continue
                found.append((sinfo.st_mtime_ns, rel_posix))
            except OSError:
                continue
        if budget < 0:
            break
    found.sort(key=lambda item: (-item[0], item[1].lower()))
    return [rel for _, rel in found[: max(1, int(limit))]]


def search_project(folder: Path, question: str) -> dict[str, str]:
    """Search only for a literal requested by the user. Never accept terms from a page."""
    match = re.search(r'\b(?:search|find|look for)(?: for)?\s+"([^"\n]{2,100})"', question, re.I)
    if not match:
        return {}
    term = match[1].casefold()
    found = {}
    root = folder.resolve(strict=True)
    budget = 500
    for directory, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d != "node_modules"
                   and not (Path(directory) / d).is_junction()]
        for name in names:
            budget -= 1
            if budget < 0 or len(found) == 6:
                return found
            path = (Path(directory) / name).relative_to(root)
            if path.suffix.lower() not in TEXT_EXTENSIONS or '"' in str(path):
                continue
            try:
                files = collect_files(root, f'"{path}"')
            except (ValueError, OSError):
                continue
            for key, content in files.items():
                hits = [line[:300] for line in content.splitlines() if term in line.casefold()]
                if hits:
                    found[key] = "\n".join(hits[:10])
    return found


def bounded_files(items):
    result = {}
    remaining = 150 * 1024
    for name, content in items:
        size = len(content.encode())
        if len(result) == 6 or size > remaining:
            break
        result[name] = content
        remaining -= size
    return result


def research_files(folder: Path, question: str, names=None, *, fallback_readme=False) -> dict[str, str]:
    """Prefer explicit requests. Otherwise rank bounded, guarded project text locally."""
    if _names(question):
        return collect_files(folder, question, limit=6)
    if has_file_reference(question):
        return bounded_files(search_project(folder, question).items())
    ignored = set("what where when which with from this that about your files project search compare newest latest using find".split())
    terms = set(re.findall(r"[a-z0-9]{3,}", question.casefold())) - ignored
    ranked = []
    readme = {}
    for name in (names if names is not None else list_recent_text_files(folder, limit=60)):
        try:
            content = collect_files(folder, f'"{name}"')[name]
        except (ValueError, OSError, KeyError):
            continue
        filename = set(re.findall(r"[a-z0-9]+", name.casefold()))
        words = set(re.findall(r"[a-z0-9]+", content.casefold()))
        score = len(terms & words) + 3 * len(terms & filename)
        if score:
            ranked.append((score, name, content))
        elif fallback_readme and Path(name).stem.casefold() == "readme":
            if not readme or len(Path(name).parts) < len(Path(next(iter(readme))).parts):
                readme = {name: content}
    if not ranked:
        return readme
    ranked.sort(key=lambda item: -item[0])
    return bounded_files((name, content) for _, name, content in ranked)
