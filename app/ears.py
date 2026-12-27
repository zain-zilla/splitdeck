"""Starts, watches and stops the ears (app/ears_worker.py) and gives live mode its addresses."""
from __future__ import annotations

import json
import os
import queue
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import unquote

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool

from app.code_room import require_code_room_request
from app.win_job import reap_process_tree

MAX_BYTES = 5 * 1024 * 1024
START_SEC, HEAR_SEC, IDLE_SEC = 60, 15, 600
# The helper gets only these. So no key of mine can ever reach it.
ENV_NAMES = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE",
             "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
             "CUDA_PATH", "CUDA_VISIBLE_DEVICES", "LD_LIBRARY_PATH"}

SPOKEN_NOTE = (
    "\n\nThe last question was spoken aloud and written down by a speech model, so a word or a number may be wrong. "
    "If it is unclear, ask one short question back. Repeat a number once when it matters. "
    "Your answer is read aloud: one to three short sentences in plain words. No lists, no headings, no code, no links. "
    "If more is needed, say so in one sentence. "
    "If Zilla wants you to make a page, a game, a drawing or code, say in one sentence that you can do it when he types it in the chat."
)


def default_command() -> list[str] | None:
    """The other Python with the speech model, or None if it is not set up on this computer."""
    folder = Path(os.environ.get("SPLITDECK_EARS_DIR") or r"C:\ai-stack\ear-test")
    python = folder / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")
    if not python.is_file() or not (folder / "models").is_dir():
        return None
    return [str(python), "-I", str(Path(__file__).with_name("ears_worker.py")), str(folder / "models")]


class Ears:
    """One helper program, one recording at a time. A crash in there never reaches SplitDeck."""

    def __init__(self, command=default_command, start_sec=START_SEC, hear_sec=HEAR_SEC, idle_sec=IDLE_SEC):
        self.command, self.start_sec, self.hear_sec, self.idle_sec = command, start_sec, hear_sec, idle_sec
        self.lock = threading.Lock()        # state and process
        self.busy = threading.Lock()        # one recording at a time
        self.proc = None
        self.answers: queue.Queue = queue.Queue()
        self.state = "off"
        self.ready = threading.Event()
        self.timer: threading.Timer | None = None

    def open(self) -> str:
        with self.lock:
            self._touch()
            if self.proc and self.proc.poll() is None:
                return self.state
            command = self.command()
            if not command:
                self.state = "not_set_up"
                return self.state
            self.answers, self.ready, self.state = queue.Queue(), threading.Event(), "loading"
            env = {k: v for k, v in os.environ.items() if k.upper() in ENV_NAMES}
            env.update(PYTHONUTF8="1", HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
            try:
                self.proc = subprocess.Popen(
                    command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            except OSError:
                self.proc, self.state = None, "not_set_up"
                return self.state
            threading.Thread(target=self._read, args=(self.proc, self.answers, self.ready), daemon=True).start()
            return self.state

    def _read(self, proc, answers, ready):
        """Runs beside everything else, because reading from a program can wait forever."""
        for line in proc.stdout:
            try:
                answer = json.loads(line)
            except ValueError:
                continue
            if ready.is_set():
                answers.put(answer)
                continue
            with self.lock:
                if proc is self.proc:
                    self.state = answer.get("status", "failed")
            ready.set()
        with self.lock:
            if proc is self.proc and self.state in ("loading", "ready"):
                self.state = "failed" if self.state == "loading" else "off"
        ready.set()
        answers.put({"status": "failed"})

    def hear(self, sound: bytes, words: str = "") -> dict:
        if not self.busy.acquire(blocking=False):
            return {"status": "busy"}
        try:
            self.open()
            proc, answers, ready = self.proc, self.answers, self.ready
            if not proc:
                return {"status": self.state}
            if not ready.wait(self.start_sec):
                self.close()
                return {"status": "failed"}
            if self.state != "ready":
                return {"status": self.state if self.state in ("full", "not_set_up") else "failed"}
            # A stuck program may not even take the sound, so the clock starts before sending.
            end = time.monotonic() + self.hear_sec
            threading.Thread(target=self._send, args=(proc, sound, words), daemon=True).start()
            try:
                answer = answers.get(timeout=max(.01, end - time.monotonic()))
            except queue.Empty:
                self.close()
                return {"status": "failed"}
            if answer.get("status") == "full":
                self.close()
            return answer
        finally:
            with self.lock:
                self._touch()
            self.busy.release()

    @staticmethod
    def _send(proc, sound, words):
        try:
            proc.stdin.write(json.dumps({"bytes": len(sound), "words": words}).encode() + b"\n" + sound)
            proc.stdin.flush()
        except (OSError, ValueError):
            pass

    def _touch(self):
        """After ten quiet minutes the graphics card is free again."""
        if self.timer:
            self.timer.cancel()
        self.timer = threading.Timer(self.idle_sec, self.close)
        self.timer.daemon = True
        self.timer.start()

    def close(self) -> None:
        with self.lock:
            proc, self.proc, self.state = self.proc, None, "off"
            if self.timer:
                self.timer.cancel()
        reap_process_tree(proc)


def register_live_routes(app: FastAPI, ears: Ears, token: str) -> None:
    """Same lock as the Code room: only SplitDeck's own page, with the key of this server run."""

    @app.post("/api/live/open")
    def live_open(request: Request):
        require_code_room_request(request, token)
        return {"status": ears.open()}

    @app.post("/api/live/status")
    def live_status(request: Request):
        require_code_room_request(request, token)
        return {"status": ears.state}

    @app.post("/api/live/close")
    def live_close(request: Request):
        require_code_room_request(request, token)
        ears.close()
        return {"status": "off"}

    @app.post("/api/live/hear")
    async def live_hear(request: Request):
        require_code_room_request(request, token)
        sound = bytearray()
        async for part in request.stream():
            sound += part
            if len(sound) > MAX_BYTES:
                raise HTTPException(413, "This recording is too long.")
        words = " ".join(unquote(request.headers.get("X-Live-Words", ""))[:2000].split())
        return await run_in_threadpool(ears.hear, bytes(sound), words) if sound else {"status": "nothing"}
