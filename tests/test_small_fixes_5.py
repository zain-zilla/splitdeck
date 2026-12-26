from __future__ import annotations

import base64
import json
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.runners import RunResult
from app.voice import VoiceConfig, fetch_elevenlabs_stream_with_timestamps


def _silent_mp3_frames(count: int = 30) -> bytes:
    frame = bytes([0xFF, 0xFB, 0x90, 0x64]) + bytes(413)
    return frame * count


def _build_char_alignment(text: str, start_sec: float = 0.0, step: float = 0.03) -> dict[str, list]:
    chars = list(text)
    return {
        "characters": chars,
        "character_start_times_seconds": [round(start_sec + i * step, 4) for i in range(len(chars))],
        "character_end_times_seconds": [round(start_sec + (i + 1) * step, 4) for i in range(len(chars))],
    }


class _ByteChunkedResp:
    """Delivers arbitrary pre-split raw byte chunks (including mid-UTF-8 character splits)."""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks
        self._i = 0

    def read1(self, _size: int = 16384) -> bytes:
        if self._i >= len(self._chunks):
            return b""
        out = self._chunks[self._i]
        self._i += 1
        return out

    def read(self, size: int = 16384) -> bytes:
        return self.read1(size)

    def close(self) -> None:
        pass


def test_point6_incremental_utf8_decoding_preserves_split_multibyte_chars_and_timings():
    """Point 6: Splitting multi-byte UTF-8 chars (’ and –) across network chunks must not corrupt text or shift alignment."""
    text = "It\u2019s ready \u2013 all checks pass."
    payload = {
        "audio_base64": base64.b64encode(_silent_mp3_frames(4)).decode("ascii"),
        "alignment": _build_char_alignment(text, 0.0, 0.05),
    }
    raw = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")

    # Find exact byte positions of ’ (\xe2\x80\x99) and – (\xe2\x80\x93) and slice RIGHT through them!
    pos_apos = raw.index("\u2019".encode("utf-8"))
    pos_dash = raw.index("\u2013".encode("utf-8"))
    chunks = [
        raw[: pos_apos + 1],       # cuts ’ after byte 1 of 3
        raw[pos_apos + 1 : pos_apos + 2],  # byte 2 of 3 alone
        raw[pos_apos + 2 : pos_dash + 2],  # completes ’, cuts – after byte 2 of 3
        raw[pos_dash + 2 :],       # completes – and rest of JSON
    ]

    cfg = VoiceConfig(api_key="sk_fake_utf8_test", voice_id="v1", coach_voice_id="v2", model_id="eleven_v4")
    res = fetch_elevenlabs_stream_with_timestamps(
        config=cfg,
        text=text,
        voice_id="v2",
        opener=lambda req, timeout=25.0: _ByteChunkedResp(chunks),
    )
    assert res.ok and res.timed_chunks is not None
    items = list(res.timed_chunks)
    assert len(items) == 1
    _audio, align = items[0]
    assert align is not None
    joined = "".join(align["characters"])
    assert "\ufffd" not in joined
    assert joined == text
    assert len(align["characters"]) == len(text)
    assert align["character_start_times_seconds"][-1] == pytest.approx((len(text) - 1) * 0.05)


class _DelayedFakeWorker:
    def __init__(self, agent: str, model: str, reply: str, delay_s: float = 0.0) -> None:
        self.agent = agent
        self.model = model
        self.reply = reply
        self.delay_s = delay_s
        self.alive = True
        self.closed = False

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def start(self) -> None:
        self.alive = True

    def send_turn(self, prompt: str, *, on_delta=None, cancel_event=None) -> ChatTurnResult:
        if self.delay_s:
            time.sleep(self.delay_s)
        low = prompt.lower()
        out = self.reply
        if "speak as one team" in low:
            out = "Auto summary first sentence in List view. Second sentence stays lit after done rebuilds."
        elif "explain" in low or "ordinary words" in low or "simple" in low and "rewrite" in low:
            out = "Coach explains simply: dark paper keeps contrast high and easy on your eyes."
        if callable(on_delta):
            on_delta(out)
        return ChatTurnResult(
            ok=True,
            text=out,
            model=self.model,
            session_id=f"sess-{self.agent}",
            usage={"input_tokens": 10, "output_tokens": 14, "cache_read_tokens": 0},
            first_word_ms=10,
            total_ms=30,
        )

    def close(self) -> None:
        self.closed = True
        self.alive = False


class _FakeRunner:
    def __init__(self, replies: dict[str, str], summary_text: str) -> None:
        self.replies = replies
        self.summary_text = summary_text

    def run(
        self,
        *,
        agent: str,
        prompt: str,
        model: str = "",
        work_dir: str = "",
        allow_edits: bool = False,
        session_id: str = "",
        extra_dirs: list[str] | None = None,
        effort: str = "",
        **_kwargs,
    ) -> RunResult:
        low = prompt.lower()
        if "speak as one team" in low:
            text = self.summary_text
        elif "explain" in low or "coach" in low or "ordinary words" in low or "rewrite" in low:
            text = "Coach explains simply: dark paper keeps contrast high and easy on your eyes."
        else:
            text = self.replies.get(agent, "OK")
        return RunResult(
            ok=True,
            text=text,
            session_id=session_id or f"sess-{agent}",
            model=model or f"fake-{agent}",
            input_tokens=12,
            output_tokens=18,
            cache_read_tokens=0,
            is_fake=True,
        )


def _find_browser() -> str | None:
    for p in [
        shutil.which("google-chrome"),
        shutil.which("chrome"),
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ]:
        if p and Path(p).exists():
            return p
    return None


@pytest.mark.skipif(shutil.which("node") is None or _find_browser() is None, reason="Node or Chrome/Edge not installed")
def test_small_fixes_5_real_browser(tmp_path: Path):
    browser = _find_browser()
    assert browser is not None

    db = Database(tmp_path / "sf5.db")
    proj_dir = tmp_path / "demo_proj"
    proj_dir.mkdir()
    p = db.create_project("Small Fixes 5", str(proj_dir), [], "Verify all 7 small fixes in browser")

    # Seed a realistic formatted answer for Points 1, 2, and 7:
    # bold, two paragraphs, heading without period, numbered list with periods, bullet list without periods, inline code, fenced code, table!
    rich_answer = (
        "## My plan\n\n"
        "**Why this works:** Speed first.\n\n"
        "We keep `app.js` simple and readable across dark boxes.\n\n"
        "1. Open app.js.\n"
        "2. Change one line.\n"
        "3. Run the tests.\n\n"
        "- Check cache\n"
        "- Keep it simple\n\n"
        "| Check | Status |\n"
        "| --- | --- |\n"
        "| Contrast | Pass |\n\n"
        "```js\nconst ok = true;\n```"
    )
    db.add_message(p["id"], "zilla", "Show me the plan with steps and contrast.", "chat")
    db.add_message(p["id"], "claude", rich_answer, "chat")
    db.add_message(p["id"], "gemini", "All checks look clean.", "chat")
    db.add_message(p["id"], "gpt", "Ready to test.", "chat")
    db.add_message(
        p["id"],
        "claude",
        (
            "**Why this works:** Dark boxes stay calm.\n\n"
            "Everything is tested cleanly.\n\n"
            "1. Open app.js.\n"
            "2. Change one line.\n"
            "3. Run the tests."
        ),
        "speaker_summary",
    )
    db.create_approval(p["id"], "plan_approved", "Approve the dark-default update")
    db.add_missing_card(p["id"], "Claude", "Which port should the staging server use?")

    env = tmp_path / ".env"
    env.write_text("ELEVENLABS_API_KEY=sk_fake_sf5_key_123456\n", encoding="utf-8")
    el_calls: list[dict] = []
    # 60 * 2 = 120 MP3 frames ≈ 3.13s so audio duration comfortably exceeds 2.4s timings
    chunk_mp3 = base64.b64encode(_silent_mp3_frames(60)).decode("ascii")

    def fake_voice_opener(req, timeout=25.0):
        body = json.loads(req.data.decode("utf-8"))
        tts_text = body["text"]
        el_calls.append({"url": req.full_url, "text": tts_text})
        n = len(tts_text)
        step = 2.4 / max(1, n)
        obj1 = {"audio_base64": chunk_mp3, "alignment": _build_char_alignment(tts_text, 0.0, step)}
        obj2 = {"audio_base64": chunk_mp3, "alignment": None}
        return _ByteChunkedResp([
            (json.dumps(obj1) + "\n").encode("utf-8"),
            (json.dumps(obj2) + "\n").encode("utf-8"),
        ])

    # Deliberately staggered delays so GPT finishes before Claude in @all -> List rebuilds DOM on `done`!
    replies = {
        "claude": "Claude confirms list auto-read stays connected.",
        "gemini": "Gemini agrees the element stays highlighted.",
        "gpt": "GPT finished first so order swaps on done.",
    }
    speaker_summary_text = "Auto summary first sentence in List view. Second sentence stays lit after done rebuilds."
    delays = {"claude": 0.14, "gemini": 0.07, "gpt": 0.01}

    runner = _FakeRunner(replies, speaker_summary_text)
    pool = ChatSessionPool(
        worker_factory=lambda ag, model, *_args, **_kw: _DelayedFakeWorker(
            ag, model or f"fake-{ag}", replies.get(ag, "OK"), delay_s=delays.get(ag, 0.0)
        )
    )

    app = create_app(db=db, runner=runner, chat_pool=pool, env_path=env, voice_opener=fake_voice_opener)

    @app.get("/api/test/el-calls")
    def _get_el_calls():
        return {"count": len(el_calls), "calls": el_calls}

    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.time() + 10
            while not server.started and time.time() < deadline:
                time.sleep(0.02)
            assert server.started
            script = Path(__file__).parent / "test_small_fixes_5.js"
            res = subprocess.run(
                ["node", str(script), browser, str(tmp_path / "chrome_prof"), url],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if res.returncode != 0:
                pytest.fail(f"test_small_fixes_5.js failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        finally:
            server.should_exit = True
            thread.join(timeout=5)
