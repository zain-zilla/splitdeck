"""Git runs in the project or a disposable repo. The source is only a fetch URL."""
from contextlib import contextmanager
from functools import lru_cache
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile

from app.win_job import TurnTree


class Stop(ValueError):
    pass


def local_folder(value):
    path = Path(value)
    if (not path.is_absolute() or str(path).startswith(("\\\\", "//")) or ".." in path.parts
            or any(ord(c) < 32 for c in str(value)) or ":" in str(path)[len(path.drive):]):
        raise Stop("Choose a local, absolute project folder.")
    resolved = path.resolve()
    if resolved != path or not (resolved / ".git").is_dir() or (resolved / ".git").resolve() != resolved / ".git":
        raise Stop("Choose the root of a local Git clone. The folder may have moved.")
    return resolved


def branch_ref(name):
    if (not re.fullmatch(r"[\w][\w./-]{0,180}", name) or ".." in name
            or any(not p or p.startswith(".") or p.endswith((".", ".lock")) for p in name.split("/"))):
        raise Stop("Check the branch name.")
    return "refs/heads/" + name


def environment():
    env = {k:v for k,v in os.environ.items() if k.upper() in {
        "SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "TEMP", "TMP", "HOME", "USERPROFILE",
        "LOCALAPPDATA", "APPDATA", "COMSPEC", "SYSTEMDRIVE", "LANG"}}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0",
               GIT_ASKPASS="", GCM_INTERACTIVE="never", GIT_OPTIONAL_LOCKS="0",
               GIT_MERGE_AUTOEDIT="no", GPT_MODE="fake", PYTHONUTF8="1", CI="1")
    return env


def run(path, args, timeout=25, extra=None, *, header=False):
    tree = TurnTree() if os.name == "nt" else None
    with tempfile.TemporaryFile() as output:
        proc = subprocess.Popen(args, cwd=path, shell=False, env={**environment(), **(extra or {})}, stdin=subprocess.DEVNULL,
                                stdout=output, stderr=subprocess.STDOUT,
                                creationflags=(subprocess.CREATE_NO_WINDOW | 4) if tree else 0,
                                start_new_session=not tree)
        try:
            if tree:
                tree.join_and_resume(proc)
            code = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            raise Stop("Time ran out. The command was stopped. Check the folder before trying again.") from None
        finally:
            if tree:
                tree.finish()
            else:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            proc.wait(timeout=3)
        if header and code == 0:
            output.seek(0)
            return code, output.read(64)
        if output.tell() > 8_000_000:
            raise Stop("Too much output to check safely.")
        output.seek(0)
        return code, output.read().decode("utf-8", "replace").rstrip("\r\n")


@lru_cache
def line_endings(exe):
    """The normal Git setting of this computer. Without it every Windows file looks changed."""
    try:
        value = subprocess.run([exe, "config", "--get", "core.autocrlf"], cwd=tempfile.gettempdir(), timeout=10,
                               stdin=subprocess.DEVNULL, capture_output=True, text=True,
                               creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0).stdout.strip().lower()
    except (OSError, subprocess.TimeoutExpired):
        value = ""
    return value if value in ("true", "input") else "false"


def git(path, *args, accept=(0,), online=False, header=False):
    exe = shutil.which("git")
    if not exe:
        raise Stop("Install Git before using this panel.")
    with tempfile.TemporaryDirectory() as empty:
        flags = ["core.hooksPath=" + empty, "core.fsmonitor=false", "submodule.recurse=false",
                 "fetch.recurseSubmodules=false", "push.recurseSubmodules=no", "commit.gpgSign=false",
                 "core.quotePath=false", "maintenance.auto=false", "gc.auto=0", "protocol.allow=never",
                 "protocol.file.allow=always", "core.autocrlf=" + line_endings(exe), "advice.detachedHead=false",
                 "user.name=SplitDeck", "user.email=splitdeck@localhost", "core.pager=cat",
                 "credential.interactive=false", "core.sshCommand=ssh -o BatchMode=yes"]
        if online:
            flags += ["protocol.https.allow=always", "protocol.ssh.allow=always", "http.followRedirects=false"]
            if os.name == "nt":
                flags += ["credential.helper=manager", "http.sslBackend=schannel"]
        argv = [exe, "--no-pager", *[arg for flag in flags for arg in ("-c", flag)], *args]
        # Codex builds as another Windows user, so its clone has another owner. Both folders were chosen by Zilla.
        settings = Path(empty) / "settings"
        settings.write_text("[safe]\n\tdirectory = *\n", encoding="utf8")
        code, text = run(path, argv, extra={"GIT_CONFIG_GLOBAL": str(settings)}, header=header)
    if code not in accept:
        raise Stop(f"Git could not {args[0]} (exit {code}). Check the folder, branch and permissions.")
    return text


def validate_repo(root):
    # Never enable a local command driver, rewrite a URL or redirect the work tree.
    names = git(root, "config", "--local", "--no-includes", "--name-only", "--list")
    for key in names.lower().splitlines():
        if key.startswith(("include", "url.", "filter.", "diff.", "merge.", "credential.", "http.",
                           "core.worktree", "core.gitproxy", "remote.origin.receivepack", "remote.origin.mirror",
                           "branch.main.mergeoptions", "gpg.")):
            raise Stop("This clone has custom Git settings. Use a plain clone for merging.")


RECOVERY = ("Your files are still there. Close the other programs working in this folder. "
            "Ask Claude to look at the folder before you continue.")


def cut_off(root):
    """Plain words for a Git step that was stopped in the middle, for example by a power cut."""
    gitdir = root / ".git"
    for name, step in (("MERGE_HEAD", "merge"), ("REVERT_HEAD", "revert"), ("CHERRY_PICK_HEAD", "cherry-pick"),
                       ("rebase-merge", "rebase"), ("rebase-apply", "rebase")):
        if (gitdir / name).exists():
            action = "Undo" if step == "revert" else step.capitalize()
            return f"{action} was interrupted. {RECOVERY}"
    if (gitdir / "index.lock").exists():
        return f"Git is busy or was interrupted. {RECOVERY}"
    return ""


def undo_paths(copy, base, change):
    paths = git(copy, "diff", "--no-renames", "--name-only", "-z",
                "--diff-filter=" + change, base, "HEAD", "--")
    return [name for name in paths.split("\0") if name]


def protect_local_files(root, restored):
    # Status omits ignored files. Path comparison follows the platform's case rules.
    tracked = {Path(name) for name in git(root, "ls-files", "-z").split("\0") if name}
    collisions = set()
    for name in restored:
        relative = Path(name)
        for part in [*reversed(relative.parents), relative]:
            if part == Path("."):
                continue
            path = root / part
            if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
                collisions.add(str(part))
                break
            if path.exists() and part not in tracked and (part == relative or not path.is_dir()):
                collisions.add(str(part))
                break
    if collisions:
        raise Stop("Undo could overwrite local work. Save these files first:\n" + "\n".join(sorted(collisions)))


def clean_main(root):
    return (not cut_off(root) and not (root / ".git/sequencer").exists()
            and git(root, "symbolic-ref", "-q", "HEAD", accept=(0, 1)) == "refs/heads/main"
            and not git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"))


def fetch(path, source, ref):
    git(path, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", str(source), ref)
    return git(path, "rev-parse", "--verify", "FETCH_HEAD^{commit}")


def restricted(name):
    base = name.split("/")[-1].lower()
    return (base in {".env", ".gitmodules", "id_rsa", "id_dsa", "id_ed25519", "id_ecdsa", "credentials.json"}
            or base.startswith(".env.") and base not in {".env.example", ".env.sample"}
            or re.search(r"\.(?:key|pem|pfx|p12|ppk|keystore|db\d*|sqlite\d*|mdb|kdbx)(?:-wal|-shm|-journal)?$", base)
            or re.search(r"(^|[_.-])(api[_-]?keys?|private[_-]?keys?|keys?|secrets?|credentials?)([_.-]|$)", base)
            and not base.endswith((".js", ".py", ".css", ".md")))


@contextmanager
def preview(project, choice):
    root, source = local_folder(project["folder"]), local_folder(choice.work)
    if source.is_relative_to(root) or root.is_relative_to(source):
        raise Stop("Pick a separate work clone.")
    ref = branch_ref(choice.branch)
    validate_repo(root)
    with tempfile.TemporaryDirectory(prefix="splitdeck-check-") as temp:
        copy = Path(temp)
        git(copy, "init", "-q", "-b", "main", "--template=")
        base = fetch(copy, root, "refs/heads/main")
        head = fetch(copy, source, ref)
        span = base + ".." + head
        count = int(git(copy, "rev-list", "--count", span))
        files = git(copy, "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z",
                    base + "..." + head, "--").split("\0")
        files = [f for f in files if f]
        history = git(copy, "log", "--format=", "--name-only", "--no-renames", "-z", span, "--")
        blocked = sorted({n for n in [*files, *history.split("\0")] if n and restricted(n)})
        tree = git(copy, "merge-tree", "--write-tree", base, head, accept=(0, 1))
        conflict = not re.fullmatch("[0-9a-f]{40,64}", tree)
        state = dict(base=base, head=head, commits=count, files=files, blocked=blocked,
                     conflict=conflict, clean=clean_main(root), stuck=cut_off(root))
        yield root, copy, state


def prepare(copy, state):
    if state["blocked"] or state["conflict"] or not state["commits"]:
        raise Stop("Resolve blocked files or conflicts and choose unmerged work.")
    git(copy, "checkout", "-q", "-B", "main", state["base"])
    git(copy, "merge", "--no-ff", "--no-edit", "--quiet", state["head"])


def unchanged(root, copy, choice, state):
    if (fetch(copy, local_folder(choice.work), branch_ref(choice.branch)) != state["head"]
            or git(root, "rev-parse", "refs/heads/main") != state["base"]):
        raise Stop("The branch or main moved. Refresh and start again.")
