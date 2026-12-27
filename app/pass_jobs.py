"""Dispatch a saved card once, through the normal lane reservation and read-only runner."""
from threading import Event, RLock, Thread
from time import monotonic

from fastapi import HTTPException

from app.adapters import work_cancel
from app.models_catalog import auto_command
from app.pass_cards import Draft, START, split_goal


class Dispatch:
    def __init__(self, app, cards, jobs, invoke, catalog, pool):
        self.pool = pool
        self.cards = cards
        self.store = cards.store
        self.jobs = jobs
        self.invoke = invoke
        self.catalog = catalog
        self.lock = RLock()
        self.pending = {}
        self.routes(app)

    def get(self, pid, cid):
        with self.store.connect() as db:
            row = db.execute("SELECT * FROM pass_cards WHERE id=? AND project=?", (cid, pid)).fetchone()
        if row is None:
            raise HTTPException(404, "Job card not found.")
        return dict(row)

    def status(self, cid, state, result=None, error=""):
        with self.store.connect() as db:
            db.execute("UPDATE pass_cards SET status=?,result=?,error=? WHERE id=?", (state, result, error, cid))

    def routes(self, app):
        base = "/api/projects/{pid}/cards"

        @app.post(base + "/draft/{mid}")
        def draft(pid: int, mid: int, split: bool = False):
            msg = self.cards.message(pid, mid)
            if split:
                return self.cards.insert(msg, split_goal(msg["content"]), "split")
            target = next(a for a in ("gpt", "claude", "gemini") if a != msg["sender"])
            item = Draft(to=target, title="Next step", text=msg["content"][:8000] or "Describe the next step.")
            return self.cards.insert(msg, [item], "manual")

        @app.patch(base + "/{cid}")
        def save(pid: int, cid: int, draft: Draft):
            with self.lock:
                card = self.get(pid, cid)
                if card["status"] != "open":
                    raise HTTPException(409, "This card is no longer open.")
                if draft.to == card["source"] and not card["batch"]:
                    raise HTTPException(400, "Pick a different AI.")
                with self.store.connect() as db:
                    db.execute("UPDATE pass_cards SET receiver=?,title=?,text=?,strength=? WHERE id=?",
                               (draft.to, draft.title, draft.text, draft.strength, cid))
            return {"ok": True}

        @app.post(base + "/{cid}/dismiss")
        def dismiss(pid: int, cid: int):
            with self.lock:
                card = self.get(pid, cid)
                if card["status"] == "waiting":
                    self.withdraw(card)
                elif card["status"] == "open":
                    self.status(cid, "dismissed")
                else:
                    raise HTTPException(409, "This job has already started.")
            return {"ok": True}

        @app.post(base + "/{cid}/return")
        def send_back(pid: int, cid: int):
            with self.lock:
                card = self.get(pid, cid)
                if card["status"] != "done" or card["receiver"] == card["source"]:
                    raise HTTPException(409, "No result to send back.")
                msg = self.cards.message(pid, card["result"])
                draft = Draft(to=card["source"], title=("Check " + card["title"])[:100],
                              text="Check this result:\n" + msg["content"][:7900])
                ids = self.cards.insert(msg, [draft], "return", card["hops"])
                self.status(cid, "returned", msg["id"])
                return ids

        @app.post(base + "/{cid}/start")
        def start(pid: int, cid: int, batch: bool = False):
            with self.lock:
                card = self.get(pid, cid)
                group = [card]
                if batch:
                    if not card["batch"]:
                        raise HTTPException(400, "This is not a split job.")
                    group = [c for c in self.cards.list(pid) if c["batch"] == card["batch"]]
                if any(c["status"] != "open" for c in group):
                    raise HTTPException(409, "Already handled.")
                receivers = {c["receiver"] for c in group}
                if len(receivers) != len(group) or receivers.intersection(self.pending):
                    raise HTTPException(409, "Choose different lanes. Only one waiting job per AI.")
                for item in group:
                    self.enqueue(item)
            return {"ok": True}

    def enqueue(self, card):
        event = Event()
        self.pending[card["receiver"]] = (card, event)
        self.status(card["id"], "waiting")
        try:
            Thread(target=self.worker, args=(card, event), daemon=True).start()
        except RuntimeError:
            self.withdraw(card)
            raise HTTPException(503, "Could not start a worker.") from None

    def withdraw(self, card):
        _, event = self.pending.pop(card["receiver"])
        event.set()
        self.status(card["id"], "open")

    def stop_waiting(self, pid, agent):
        with self.lock:
            waiting = [c for c, _ in self.pending.values() if c["project"] == pid
                       and (not agent or c["receiver"] == agent or c["kind"] == "relay" and c["source"] == agent)]
            for card in waiting:
                self.withdraw(card)
            return bool(waiting)

    def reserve(self, project, card):
        source = card["source"] if card["kind"] == "relay" else None
        return self.jobs.acquire(project, "chat", [card["receiver"]], card["title"], handover_from=source)

    def worker(self, card, cancelled):
        # Waiting is cancellable until the exact point the lane is reserved.
        pid, agent, cid = card["project"], card["receiver"], card["id"]
        project = self.store.get_project(pid)
        while True:
            with self.lock:
                if cancelled.is_set():
                    return
                try:
                    job = self.reserve(project, card)
                except HTTPException as exc:
                    if exc.status_code != 409:
                        self.withdraw(card)
                        return
                else:
                    self.pending.pop(agent)
                    break
            cancelled.wait(.2)
        try:
            self.status(cid, "running")
            self.run(project, card, job)
        except Exception:
            self.status(cid, "failed", error="Job failed. Check the AI and try a new card.")
        finally:
            self.jobs.release()

    def run(self, project, card, job):
        pid, agent, text = project["id"], card["receiver"], card["text"]
        level = card["strength"]
        if card["kind"] == "relay" and self.pool:
            if not self.pool.reset_if_idle(pid, card["source"]):
                self.status(card["id"], "failed", error="The first AI is still working.")
                return
        job.levels[agent] = level
        self.store.add_message(pid, "zilla", text, kind="chat")
        model, effort = auto_command(agent, level, self.catalog.get_catalog())
        started = monotonic()
        token = work_cancel.set(job.cancel)
        try:
            if job.cancel.is_set():
                self.status(card["id"], "stopped")
                return
            result = self.invoke(agent=agent, prompt=text, model=model, proj={**project, "extra_folders": []},
                                 session_id="", phase="chat", allow_edits=False, effort=effort)
        finally:
            work_cancel.reset(token)
        elapsed = int((monotonic() - started) * 1000)
        self.store.log_turn(pid, agent, model, "chat", len(text), len(text), result.input_tokens,
                            result.cache_read_tokens, result.output_tokens, elapsed, result.ok, strength=level)
        with self.jobs.lock:
            job.finishing = True
        if job.cancel.is_set():
            self.status(card["id"], "stopped")
        elif not result.ok:
            self.status(card["id"], "failed", error="The AI could not finish this job.")
        else:
            # Card results never create suggestions. Returning one needs another explicit press.
            answer = result.text.partition(START)[0].strip() or "No answer text."
            msg = self.store.add_message(pid, agent, answer, kind="chat", model=result.model or model,
                                         strength=level, total_ms=elapsed)
            self.status(card["id"], "done", msg["id"])
