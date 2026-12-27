"""In-memory reservations. A request and its worker threads share one Job."""
from contextvars import ContextVar, copy_context
from dataclasses import dataclass, field
from pathlib import Path
from threading import Event, Lock
from time import time, monotonic
from uuid import uuid4

from fastapi import HTTPException

from app.protocol import VALID_AGENTS


def short_title(text):
    return " ".join(text.split()[:6])[:120]


@dataclass
class Job:
    project_id: int
    action: str
    agents: list[str]
    title: str
    folder: Path | None
    id: str = field(default_factory=lambda: uuid4().hex)
    started_at: float = field(default_factory=time)
    cancel: Event = field(default_factory=Event)
    finished: Event = field(default_factory=Event)
    finishing: bool = False
    question_id: int | None = None
    levels: dict = field(default_factory=dict)

    def __post_init__(self):
        self.waiting_on = self.agents.copy()
        self.independent = self.action == "chat" and len(self.agents) > 1
        self.events = {a: Event() if self.independent else self.cancel for a in self.agents}
        self.exited = {a: Event() for a in self.agents}

    def public(self):
        stopping = [a for a, ev in self.events.items() if ev.is_set()]
        return dict(id=self.id, project_id=self.project_id, action=self.action,
                    agents=self.agents, waiting_on=self.waiting_on, started_at=self.started_at,
                    stopping=bool(stopping), stopping_agents=stopping, finishing=self.finishing,
                    title=self.title, question_id=self.question_id, levels=self.levels.copy())


current_job: ContextVar[Job | None] = ContextVar("current_job", default=None)


def submit(pool, fn, *args, **kwargs):
    return pool.submit(copy_context().run, fn, *args, **kwargs)


class Jobs:
    def __init__(self):
        self.lock = Lock()
        self.active = {}

    def acquire(self, project, action, agents, title="", cancel=None, handover_from=None):
        agents = list(dict.fromkeys(a for a in agents if a in VALID_AGENTS))
        folder = Path(project["folder"]).resolve() if handover_from or action in {"approve", "fix"} else None
        job = Job(project["id"], action, agents, short_title(title or project["brief"]) or action,
                  folder, cancel=cancel or Event())
        with self.lock:
            for other in self.active.values():
                if handover_from in other.agents:
                    self.conflict(handover_from, other)
                for agent in agents:
                    if agent in other.agents:
                        self.conflict(agent, other)
                if folder and other.folder and (folder.is_relative_to(other.folder) or other.folder.is_relative_to(folder)):
                    raise HTTPException(409, "Another build is still running in this folder.")
            self.active[job.id] = job
        current_job.set(job)
        return job

    @staticmethod
    def conflict(agent, other):
        name = "GPT" if agent == "gpt" else agent.title()
        raise HTTPException(409, f"{name} is still working on '{other.title}'.")

    def speaker(self, agent):
        # A manual summary can fall back to a different speaker at runtime.
        job = current_job.get()
        with self.lock:
            if agent not in job.agents:
                for other in self.active.values():
                    if other is not job and agent in other.agents:
                        self.conflict(agent, other)
                job.agents = [agent]
                job.events = {agent: job.cancel}
            job.waiting_on = [agent]
            return job.events[agent]

    def release(self):
        job = current_job.get()
        with self.lock:
            self.active.pop(job.id)
            job.finished.set()
            for event in job.exited.values():
                event.set()
        current_job.set(None)

    def snapshot(self):
        with self.lock:
            return [job.public() for job in self.active.values()]

    def stop(self, pid, agent=None, job_id=None):
        if agent and agent not in VALID_AGENTS:
            raise HTTPException(400, "Unknown AI.")
        waits = []
        finishing = False
        with self.lock:
            for job in self.active.values():
                if job.project_id != pid or (job_id and job.id != job_id) or (agent and agent not in job.agents):
                    continue
                if job.finishing:
                    finishing = True
                    continue
                if agent and job.independent:
                    job.events[agent].set()
                    waits.append(job.exited[agent] if agent in job.exited else job.finished)
                else:
                    job.cancel.set()
                    for ev in job.events.values():
                        ev.set()
                    waits.append(job.finished)
        deadline = monotonic() + 5
        for event in waits:
            if not event.wait(max(0, deadline - monotonic())):
                raise HTTPException(409, "Shutdown not confirmed after 5 seconds. Job stays locked until workers exit. Some files may already have changed.")
        if finishing:
            raise HTTPException(409, "Already finishing. This step cannot be stopped safely.")
        return bool(waits)
