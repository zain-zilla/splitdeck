"""Create only the demo's two flat Git snapshots, even on PCs without Git.

No hooks, global config, external commands or paths from the visitor. Standard
loose objects and a v2 index let Git inspect the sample if it is installed.
"""
from hashlib import sha1
from pathlib import Path
import struct
import zlib


def snapshot(project: Path, branch: str, message: str, parent: str = "") -> str:
    git = project / ".git"
    heads = git / "refs/heads"
    heads.mkdir(parents=True, exist_ok=True)

    def save(kind, body):
        raw = f"{kind} {len(body)}\0".encode() + body
        oid = sha1(raw).hexdigest()
        folder = git / "objects" / oid[:2]
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / oid[2:]
        if not path.exists():
            path.write_bytes(zlib.compress(raw))
        return oid

    files = ["README.md"] if branch == "main" else ["README.md", "countdown.py"]
    tree = b""
    index = b"DIRC" + struct.pack(">II", 2, len(files))
    for name in files:
        data = (project / name).read_bytes()
        blob = bytes.fromhex(save("blob", data))
        tree += b"100644 " + name.encode() + b"\0" + blob
        # Empty stat cache forces Git to re-check the file on first use.
        entry = struct.pack(">10I20sH", 0, 0, 0, 0, 0, 0, 0o100644, 0, 0,
                            len(data), blob, len(name)) + name.encode() + b"\0"
        index += entry + bytes(-len(entry) % 8)
    (git / "index").write_bytes(index + sha1(index).digest())
    author = "SplitDeck Demo <demo@example.invalid> 1700000000 +0000"
    previous = f"parent {parent}\n" if parent else ""
    commit = save("commit", (
        f"tree {save('tree', tree)}\n{previous}author {author}\n"
        f"committer {author}\n\n{message}\n"
    ).encode())
    (heads / branch).write_bytes(f"{commit}\n".encode())
    (git / "HEAD").write_bytes(f"ref: refs/heads/{branch}\n".encode())
    return commit
