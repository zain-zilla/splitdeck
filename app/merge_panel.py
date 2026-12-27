"""Remember choices and completed operations. Never persist permission or green lamps."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
from typing import Literal

from fastapi import HTTPException

from app import merge_checks as checks, ok_window
from app.merge_git import (
    RECOVERY, Stop, branch_ref, clean_main, cut_off, fetch, git, local_folder, prepare,
    preview, unchanged, validate_repo, protect_local_files, undo_paths,
)

INSTALL = Path(__file__).resolve().parents[1]
BUSY = threading.Lock()


def require_main(root, base):
    validate_repo(root)
    if stuck := cut_off(root):
        raise Stop(stuck)
    if not clean_main(root):
        raise Stop("Switch to main and finish or save all changes first.")
    if git(root, "rev-parse", "HEAD") != base:
        raise Stop("Main moved. Refresh and start again.")


def github(root):
    url = git(root, "remote", "get-url", "--push", "--all", "origin")
    if not re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)[\w.-]+/[\w.-]+", url):
        raise Stop("Set one GitHub destination for origin first.")
    return url


def undo(project, root, receipt):
    base = git(root, "rev-parse", "refs/heads/main")
    commit = receipt["commit"]
    if commit not in git(root, "rev-list", "--first-parent", "main").splitlines():
        raise Stop("The recorded merge is no longer on main.")
    # Detect conflicts without starting a revert in the project.
    with tempfile.TemporaryDirectory(prefix="splitdeck-undo-") as tmp:
        copy = Path(tmp)
        git(copy, "init", "-q", "-b", "main", "--template=")
        fetch(copy, root, "refs/heads/main")
        git(copy, "checkout", "-q", "-B", "main", base)
        try:
            git(copy, "revert", "-m", "1", "--no-edit", commit)
        except Stop:
            raise Stop("Newer work conflicts with this undo. Your folder is unchanged.") from None
        tree = git(copy, "rev-parse", "HEAD^{tree}")
        restored = undo_paths(copy, base, "AMT")
        removed = undo_paths(copy, base, "D")
    protect_local_files(root, restored)
    require_main(root, base)
    removals = "\n".join(removed) or "None"
    ok_window.require_click(project, ok_window.UNDO,
                            f"{receipt['branch']} into main at {base}\nFiles removed from this folder:\n{removals}\n"
                            f"git revert -m 1 --no-commit {commit}")
    protect_local_files(root, restored)
    require_main(root, base)
    try:
        git(root, "revert", "-m", "1", "--no-commit", commit)
        if git(root, "write-tree") != tree:
            raise Stop("The undo files changed.")
        new = git(root, "commit-tree", tree, "-p", base, "-m", "Undo merge " + commit)
        publish(root, new, base)
    except Stop as exc:
        raise Stop(f"Undo stopped. Nothing was undone on main. {RECOVERY} {exc}") from exc
    finish(root, "revert")
    return new


def finish(root, operation):
    # Main already moved. Don't tell the user to repeat a completed operation.
    try:
        git(root, operation, "--quit")
    except Stop as exc:
        raise Stop(f"Git saved the change on main but could not finish cleanup. {RECOVERY}") from exc


def publish(root, new, base):
    if git(root, "symbolic-ref", "HEAD") != "refs/heads/main":
        raise Stop("The current branch changed. Start again.")
    git(root, "update-ref", "refs/heads/main", new, base)


class Panel:
    def __init__(self, store, runner):
        self.store, self.runner = store, runner
        self.results = {}

    def read(self, pid):
        with self.store.connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS merge_options (project INTEGER PRIMARY KEY, body TEXT)")
            row = db.execute("SELECT body FROM merge_options WHERE project=?", (pid,)).fetchone()
            return json.loads(row[0]) if row else {}

    def save(self, pid, data):
        with self.store.connect() as db:
            db.execute("INSERT OR REPLACE INTO merge_options VALUES (?,?)", (pid, json.dumps(data)))

    def status(self, project):
        data = self.read(project["id"])
        root = Path(project["folder"])
        return dict(**data, repo=(root / ".git").is_dir(), own=root == INSTALL,
                    builder=project["roles"]["builder"])

    def after(self, project, action, data):
        root = local_folder(project["folder"])
        validate_repo(root)
        receipt = data.get("receipt")
        if not receipt or receipt["folder"] != str(root):
            raise Stop("No completed merge here.")
        commit = receipt["commit"]
        if action == "restart":
            if root != INSTALL or os.name != "nt":
                raise Stop("Restart is only available in the SplitDeck project.")
            ok_window.require_click(project, ok_window.RESTART, "Run Start SplitDeck.ps1")
            subprocess.Popen(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(root/"Start SplitDeck.ps1")],
                             cwd=root, creationflags=subprocess.CREATE_NO_WINDOW)
            return "Restart requested."
        if action == "undo":
            if receipt.get("undone"):
                raise Stop("This merge is already undone.")
            new = undo(project, root, receipt)
            if receipt["pushed"]:
                # GitHub still has the merge, so the undo can go online too.
                receipt.update(commit=new, pushed=False, undone=True)
            else:
                del data["receipt"]
            self.save(project["id"], data)
            return "Undone with a new commit. History stays. Files added by the merge leave the folder. Nothing was pushed."
        require_main(root, commit)
        url = github(root)
        ok_window.require_click(project, ok_window.PUSH, f"git push {url} {commit}:refs/heads/main")
        require_main(root, commit)
        if github(root) != url:
            raise Stop("The destination changed. Start again.")
        git(root, "push", "--no-follow-tags", "--", url, commit + ":refs/heads/main", online=True)
        receipt["pushed"] = True
        self.save(project["id"], data)
        return "Pushed the approved commit to GitHub."

    def perform(self, project, action, choice=None):
        if not BUSY.acquire(blocking=False):
            raise Stop("Another Git operation is running. Wait for it to finish.")
        try:
            pid = project["id"]
            data = self.read(pid)
            if action in {"undo", "push", "restart"}:
                return dict(message=self.after(project, action, data), **data)
            if choice is None:
                raise Stop("Choose the work folder and branch first.")
            with preview(project, choice) as (root, copy, state):
                fingerprint = (state["base"], state["head"], choice.model_dump_json(), project["roles"]["builder"])
                if self.results.get(pid, (None,))[0] != fingerprint:
                    self.results[pid] = (fingerprint, {})
                lamps = self.results[pid][1]
                data["choice"] = choice.model_dump()
                self.save(pid, data)
                if action in ("tests","check"):
                    lamps.pop(action, None)
                    prepare(copy, state)
                    state.update(lamps)
                    if action == "tests":
                        answer = checks.run_tests(project, copy, state, choice)
                    else:
                        answer = checks.check(project, copy, state, choice, self.runner)
                    unchanged(root, copy, choice, state)
                    lamps[action] = answer
                    state["clean"] = clean_main(root)
                state.update(lamps)
                state["ready"] = bool(state["clean"] and not state["blocked"] and not state["conflict"]
                                      and state["commits"] and all(lamps.get(k,{}).get("ok") for k in ("tests","check")))
                if action == "merge":
                    if not state["ready"]:
                        raise Stop("Refresh and pass all three checks first.")
                    self.results.pop(pid)
                    self.merge(project, choice, root, copy, state, data)
                    return dict(message="Merged into main. Nothing was pushed.", **data)
                return dict(state=state, **data)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise Stop("Could not finish. Check the folder and try again.") from exc
        finally:
            BUSY.release()

    def merge(self, project, choice, root, copy, state, data):
        base, head = state["base"], state["head"]
        prepare(copy, state)
        tree = git(copy, "rev-parse", "HEAD^{tree}")
        known = "\n".join(f"{k} — {v}" for k,v in choice.known.items())
        ok_window.require_click(project, ok_window.MERGE,
            f"{choice.branch} from {choice.work}\n{len(state['files'])} files · main {base}\n"
            f"Built by {choice.builder} · checked by {choice.reviewer} · {choice.suite}\n"
            f"{checks.asset_notice(checks.assets(state))}"
            f"Known failures\n{known or 'None'}\ngit merge --no-ff --no-commit --no-overwrite-ignore {head}")
        unchanged(root, copy, choice, state)
        require_main(root, base)
        if fetch(root, copy, "refs/heads/main") != git(copy, "rev-parse", "HEAD"):
            raise Stop("The temporary copy changed. Start again.")
        require_main(root, base)
        try:
            git(root, "merge", "--no-ff", "--no-commit", "--no-overwrite-ignore", head)
            if (git(root, "rev-parse", "HEAD") != base or git(root, "symbolic-ref", "HEAD") != "refs/heads/main"
                    or git(root, "rev-parse", "MERGE_HEAD") != head or git(root, "write-tree") != tree):
                raise Stop("Main or the merged files changed.")
            new = git(root, "commit-tree", tree, "-p", base, "-p", head,
                      "-m", "Merge " + choice.branch + " into main via SplitDeck")
            unchanged(root, copy, choice, state)
            publish(root, new, base)
        except Stop as exc:
            raise Stop(f"Merge stopped. Nothing was merged into main. {RECOVERY} {exc}") from exc
        finish(root, "merge")
        data["receipt"] = dict(commit=new, branch=choice.branch,
                               folder=str(root), pushed=False)
        self.save(project["id"], data)


class Job:
    """A long step keeps running when the page is closed. The page asks again until it is done."""
    def __init__(self, action, work):
        self.action, self.done, self.result, self.error = action, threading.Event(), None, None

        def body():
            try:
                self.result = work()
            except (Stop, HTTPException) as error:
                self.error = str(getattr(error, "detail", error))
            except Exception:
                self.error = "This step failed. Check the folder and try again."
            finally:
                self.done.set()
        threading.Thread(target=body, daemon=True).start()


def register(app, store, require_project, runner, patience=15):
    panel = Panel(store, runner)
    path = "/api/projects/{project_id}/ready"
    running, lock = {}, threading.Lock()

    def answer(pid):
        job = running.get(pid)
        if job is None:
            raise HTTPException(409, "Nothing is running. Press Refresh.")
        if not job.done.wait(patience):
            return dict(running=job.action)
        with lock:
            if running.get(pid) is job:
                del running[pid]
        if job.error:
            raise HTTPException(409, job.error)
        return job.result

    @app.get(path)
    def ready(project_id:int):
        state = panel.status(require_project(project_id))
        job = running.get(project_id)
        return {**state, "running": job.action if job else None}

    @app.get(path + "/result")
    def result(project_id:int):
        require_project(project_id)
        return answer(project_id)

    @app.post(path + "/{action}")
    def request_operation(project_id:int, action:Literal["preview","tests","check","merge","undo","push","restart"],
                          choice:checks.Choice | None = None):
        project = require_project(project_id)
        with lock:
            if project_id in running and not running[project_id].done.is_set():
                raise HTTPException(409, "Another step is still running here. Wait for it to finish.")
            running[project_id] = Job(action, lambda: panel.perform(project, action, choice))
        return answer(project_id)
