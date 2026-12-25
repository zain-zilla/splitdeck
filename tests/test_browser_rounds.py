"""Run the UI in a separate Chromium profile against an isolated fake-AI server."""
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.adapters import AdapterRegistry
from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner
from test_live_chat import ControlledAdapter


class SlowStreamingWorker:
    """Fake persistent chat worker that streams words slowly so the real browser can observe live deltas and Stop."""

    def __init__(self, agent: str, model: str) -> None:
        self.agent = agent
        self.model = model
        self.alive = True
        self.closed = False

    def is_alive(self) -> bool:
        return self.alive and not self.closed

    def start(self) -> None:
        self.alive = True

    def send_turn(self, prompt: str, *, on_delta=None, cancel_event: threading.Event | None = None) -> ChatTurnResult:
        t0 = time.perf_counter()
        # Match against the latest user message in the prompt (so DB recaps of earlier test turns never shadow the newest command)
        latest = prompt.split("[ZILLA")[-1] if "[ZILLA" in prompt else prompt
        if "SLOW_LONG_APPROVAL_TEST" in latest:
            chunks = [
                f"Paragraph {i}: **detailed** review note with `code_{i}` and steady streaming text so the chat grows while the approval stays pinned.\n\n"
                for i in range(1, 9)
            ]
            delay = 0.08
        elif "SAFE_MD_XSS_TEST" in latest:
            chunks = [
                "Here is **bold** and `inline()`.\n\n",
                "- bullet one\n- bullet two\n\n",
                "```js\nconst ok = 1 < 2;\n```\n\n",
                "Unsafe? <script>window.__xss=1</script> <img src=x onerror=\"window.__xss=2\">",
            ]
            delay = 0.05
        elif "SLOW_STOP_TEST" in latest:
            chunks = ["Alpha ", "Bravo ", "Charlie ", "Delta ", "Echo ", "Foxtrot ", "Golf ", "Hotel"]
            delay = 0.25
        elif "SLOW_STREAM_TEST" in latest:
            chunks = ["Streamed ", "word ", "by ", "word!"]
            delay = 0.14
        else:
            chunks = [f"{self.agent.upper()} ", "reply ok"]
            delay = 0.02

        first_ms = None
        out = []
        for ch in chunks:
            # Sleep in small slices so Stop interrupts quickly
            waited = 0.0
            while waited < delay:
                if cancel_event and cancel_event.is_set():
                    self.alive = False
                    return ChatTurnResult(
                        ok=False, text="", model=self.model, stopped=True,
                        total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
                    )
                step = min(0.02, delay - waited)
                time.sleep(step)
                waited += step
            if first_ms is None:
                first_ms = max(1, int((time.perf_counter() - t0) * 1000))
            out.append(ch)
            if on_delta:
                on_delta(ch)

        return ChatTurnResult(
            ok=True,
            text="".join(out).strip(),
            model=self.model,
            usage={"input_tokens": 25, "cache_read_tokens": 10, "output_tokens": 8},
            first_word_ms=first_ms,
            total_ms=max(1, int((time.perf_counter() - t0) * 1000)),
        )

    def cancel_active(self) -> None:
        self.alive = False

    def close(self) -> None:
        self.closed = True
        self.alive = False


class NoUsage:
    def get_gemini_limits(self):
        return {"available": False}

    get_gpt_limits = get_gemini_limits


def test_browser_audio_is_muted_before_launch():
    launcher = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
    args = launcher.split("spawn(browser, [", 1)[1].split("], {stdio:", 1)[0]
    assert '"--mute-audio"' in args


def test_browser_rounds(tmp_path):
    browser = next((p for p in [
        shutil.which("google-chrome"), shutil.which("chromium"),
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ] if p and Path(p).exists()), None)
    if not browser or not shutil.which("node"):
        pytest.skip("Browser tests require Chrome/Edge and Node")
    db = Database(tmp_path / "browser.db")
    for name in ("A", "B"):
        folder = tmp_path / name
        folder.mkdir()
        db.create_project(name, str(folder), [], "Test")
    adapters = {a: ControlledAdapter(a, delay_sec=0.05) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    chat_pool = ChatSessionPool(
        gpt_mode="codex",
        worker_factory=lambda a, m, s: SlowStreamingWorker(a, m),
    )
    app = create_app(
        db=db,
        runner=runner,
        gpt_mode="codex",
        usage_provider=NoUsage(),
        chat_pool=chat_pool,
        env_path=tmp_path / ".env",
        voice_opener=lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("tests must never call ElevenLabs")),
    )
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(.025)
            assert server.started
            import os
            cmd = ["node", str(Path(__file__).with_suffix(".js")), browser, str(tmp_path / "chrome"), url]
            shot_dir = os.environ.get("SPLITDECK_SCREENSHOT_DIR", "").strip()
            if shot_dir:
                cmd.append(shot_dir)
            subprocess.run(cmd, check=True, timeout=150)
        finally:
            server.should_exit = True
            chat_pool.close_all()
            thread.join(5)
