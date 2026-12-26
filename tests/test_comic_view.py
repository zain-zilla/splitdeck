from __future__ import annotations

import os
import re
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app.adapters import AdapterRegistry, AdapterResult
from app.chat_sessions import ChatSessionPool, ChatTurnResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner
from app.usage import UsageProvider


class NoUsage(UsageProvider):
    def get_gemini_limits(self):
        return {
            "available": True,
            "windows": [{"label": "5-hour", "status": "ok", "percent_left": 92, "display": "92% left"}],
            "note": "",
        }

    def get_gpt_limits(self):
        return {
            "available": True,
            "windows": [{"label": "5-hour", "status": "ok", "percent_left": 76, "display": "76% left"}],
            "note": "",
        }


class ComicTestAdapter:
    def __init__(self, name: str):
        self.name = name
        self.is_fake = False

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300, effort=""):
        if role == "web":
            time.sleep({"claude": 0.1, "gpt": 0.3, "gemini": 1.5}[self.name])
            answers = {
                "claude": "Web search worked this time. Apollo 11 landed on the Moon on 1969-07-20.\nhttps://www.nasa.gov/mission/apollo-11/",
                "gpt": "I'll check NASA and ESA... Apollo 11 returned to Earth on 1969-07-24.\nhttps://www.nasa.gov/mission/apollo-11/\nhttps://www.esa.int/",
                "gemini": "I have web search available now. Apollo 11 launched on 1969-07-16.",
            }
            return AdapterResult(ok=True, text=answers[self.name], model="test", duration_ms=1500)
        if role == "speaker_summary":
            return AdapterResult(
                ok=True,
                text="Two say ready and one recommends lowering room echo first. Approve when ready to proceed.",
                model=model or "haiku",
                session_id="",
                duration_ms=25,
            )
        if role == "plan":
            return AdapterResult(ok=True, text="Plan ready.\nMISSING: Which output folder should we use?", model="sonnet", session_id="p1", duration_ms=20)
        return AdapterResult(ok=True, text=f"{self.name} checked.\nSCORE: 9/10\nSAFE TO MERGE", model=model or self.name, session_id="s1", duration_ms=20)


class StaggeredComicWorker:
    """
    Deterministic streaming worker for testing:
    - Two AIs streaming at once (Claude starts first & stays big until done; GPT takes over next)
    - Switching Comic <-> List mid-stream
    - XSS payload staying literal text
    - Long text + code block + long URL
    """

    def __init__(self, agent: str, model: str, gates: dict[str, threading.Event]):
        self.agent = agent
        self.model = model
        self.gates = gates
        self.alive = False

    def start(self) -> None:
        self.alive = True

    def is_alive(self) -> bool:
        return self.alive

    def close(self) -> None:
        self.alive = False

    def cancel_active(self) -> None:
        self.alive = False

    def send_turn(self, prompt: str, on_delta=None, cancel_event=None, timeout_sec: float = 120.0) -> ChatTurnResult:
        if "Do NOT invent" in prompt or "short summary" in prompt.lower() or "WHAT EACH SAID" in prompt:
            txt = "Two say ready and one says lower the room echo first. Approve when you want to start."
            if on_delta:
                on_delta(txt)
            return ChatTurnResult(ok=True, text=txt, model="claude-haiku-4-5", first_word_ms=15, total_ms=30)

        if "XSS_AND_LONG_TEST" in prompt:
            if self.agent == "claude":
                txt = (
                    "It is ready. All tests passed cleanly. "
                    "Check literal script <script>window.__comicXss=1</script> and <img src=x onerror=window.__comicXss=2> "
                    "plus extra details that go well beyond one hundred and sixty characters so Read all definitely shows up here.\n\n"
                    "```js\nconsole.log('inside code block');\n```"
                )
            elif self.agent == "gemini":
                txt = (
                    "Yes. The voice starts in half a second. "
                    "Here is a very long URL https://example.com/" + ("superlongsegment" * 10) + " that must wrap safely."
                )
            else:
                txt = (
                    "Wait. Turn the echo down first. The room is at 47, and 10 is enough for crisp voice output. "
                    "Here is a full explanation with extra sentences so Read all opens the full scrollable answer cleanly.\n\n"
                    "| Setting | Value |\n| --- | --- |\n| Room | 10 |\n| Echo | Low |"
                )
            if on_delta:
                on_delta(txt)
            return ChatTurnResult(
                ok=True,
                text=txt,
                model={"claude": "claude-opus-4", "gemini": "gemini-4-neon-high", "gpt": "gpt-6.3-astra"}[self.agent],
                strength="low",
                first_word_ms=18,
                total_ms=45,
            )

        if "MID_SWITCH_TEST" in prompt:
            parts = ["Live ", "stream ", "survives ", "Comic ", "and ", "List ", "switch!"]
            for p in parts:
                if cancel_event and cancel_event.is_set():
                    return ChatTurnResult(ok=False, text="", model=self.model, stopped=True, total_ms=50)
                if on_delta:
                    on_delta(p)
                time.sleep(0.08)
            return ChatTurnResult(
                ok=True,
                text="".join(parts),
                model="gpt-6.3-astra",
                strength="low",
                first_word_ms=20,
                total_ms=560,
            )

        if "DUAL_STREAM_TEST" in prompt:
            if self.agent == "claude":
                if on_delta:
                    on_delta("Claude starts first. ")
                self.gates["claude_started"].set()
                self.gates["release_claude"].wait(timeout=8)
                if on_delta:
                    on_delta("Claude finishes cleanly.")
                return ChatTurnResult(
                    ok=True,
                    text="Claude starts first. Claude finishes cleanly.",
                    model="claude-sonnet-4-5",
                    strength="high",
                    first_word_ms=20,
                    total_ms=120,
                )
            if self.agent == "gpt":
                self.gates["claude_started"].wait(timeout=8)
                if on_delta:
                    on_delta("GPT begins second. ")
                self.gates["gpt_started"].set()
                self.gates["release_gpt"].wait(timeout=8)
                if on_delta:
                    on_delta("GPT finishes after Claude.")
                return ChatTurnResult(
                    ok=True,
                    text="GPT begins second. GPT finishes after Claude.",
                    model="gpt-6.3-astra",
                    strength="low",
                    first_word_ms=30,
                    total_ms=240,
                )
            # Gemini finishes quickly after GPT starts
            self.gates["gpt_started"].wait(timeout=8)
            if on_delta:
                on_delta("Gemini chimes in briefly.")
            return ChatTurnResult(
                ok=True,
                text="Gemini chimes in briefly.",
                model="gemini-4-neon-high",
                strength="high",
                first_word_ms=25,
                total_ms=180,
            )

        reply = f"{self.agent.upper()} reply for: {prompt.splitlines()[-1][:60]}"
        if on_delta:
            on_delta(reply)
        return ChatTurnResult(ok=True, text=reply, model=self.model or self.agent, first_word_ms=15, total_ms=30)


def test_comic_files_follow_theme_variable_and_safe_dom_rules() -> None:
    root = Path(__file__).resolve().parent.parent
    comic_js = (root / "static" / "comic.js").read_text(encoding="utf-8")
    comic_css = (root / "static" / "comic.css").read_text(encoding="utf-8")

    # Rule 13: No fixed colors in comic.js; all theme variables on .comic-theme-alien in comic.css
    assert not re.search(r"#[0-9a-fA-F]{3,8}\b", comic_js), "comic.js must not hardcode hex colors"
    assert "rgb(" not in comic_js.lower() and "rgba(" not in comic_js.lower(), "comic.js must not hardcode rgb() colors"
    assert ".comic-theme-alien" in comic_css
    assert "--comic-paper" in comic_css and "--comic-c" in comic_css and "--comic-g" in comic_css and "--comic-p" in comic_css
    assert (root / "static" / "look" / "alien_host.webp").is_file()

    # Rule 14: Never render raw HTML in comic.js
    assert "innerHTML" not in comic_js
    assert "insertAdjacentHTML" not in comic_js


def test_comic_pure_logic_rounds_preview_and_big_agent() -> None:
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to unit-test static/comic.js")

    comic_path = Path(__file__).resolve().parent.parent / "static" / "comic.js"
    js_script = f"""
    const C = require({str(comic_path)!r});

    // 1. Short preview: normal, very long word, only code, table, empty
    const pEmpty = C.makeShortPreview("");
    if (pEmpty.preview !== "" || pEmpty.truncated !== false) throw Error("empty failed");

    const pShort = C.makeShortPreview("It is ready. All tests passed.");
    if (pShort.preview !== "It is ready. All tests passed." || pShort.truncated !== false) throw Error("short failed");

    const pLong = C.makeShortPreview("First sentence is crisp. Second sentence is also crisp. Third sentence pushes past the short summary so it should cut cleanly after two sentences and show Read all.");
    if (pLong.preview.length > 160 || !pLong.truncated) throw Error("long cut failed: " + pLong.preview);
    if (!pLong.preview.includes("First sentence is crisp.")) throw Error("missing lead sentence");

    const pHugeWord = C.makeShortPreview("x".repeat(240));
    if (pHugeWord.preview.length > 160 || !pHugeWord.truncated || !pHugeWord.preview.endsWith("…")) throw Error("huge word failed");

    const pOnlyCode = C.makeShortPreview("```python\\nprint(123)\\n```");
    if (!pOnlyCode.truncated || !pOnlyCode.isCodeOnly || pOnlyCode.preview.includes("print(123)")) throw Error("only code failed");

    const pOnlyTable = C.makeShortPreview("| A | B |\\n| --- | --- |\\n| 1 | 2 |");
    if (!pOnlyTable.truncated || pOnlyTable.preview.includes("|")) throw Error("only table failed");

    // 2. Grouping into rounds
    const msgs = [
      {{ id: 1, sender: "zilla", kind: "chat", content: "Round one question" }},
      {{ id: 2, sender: "claude", kind: "chat", content: "Claude R1" }},
      {{ id: 3, sender: "gpt", kind: "chat", content: "GPT R1" }},
      {{ id: 4, sender: "claude", kind: "speaker_summary", content: "Summary R1" }},
      {{ id: 5, sender: "zilla", kind: "chat", content: "Round two question" }},
      {{ id: 6, sender: "gemini", kind: "chat", content: "Gemini R2" }},
      {{ id: 7, sender: "system", kind: "error", content: "CLAUDE did not answer (chat): refused" }},
    ];
    const rounds = C.groupMessagesIntoRounds(msgs, null);
    if (rounds.length !== 2) throw Error("expected 2 rounds, got " + rounds.length);
    if (rounds[0].userMessage.content !== "Round one question") throw Error("R1 caption wrong");
    if (rounds[0].speakerSummary.content !== "Summary R1") throw Error("R1 summary wrong");
    if (rounds[1].agents.gemini.content !== "Gemini R2") throw Error("R2 gemini wrong");
    if (!rounds[1].errors.claude || !rounds[1].errors.claude.content.includes("refused")) throw Error("R2 claude error missing");

    // Single-AI round -> only 1 solo panel
    const soloRound = C.groupMessagesIntoRounds([
      {{ id: 10, sender: "zilla", kind: "chat", content: "Ask GPT" }},
      {{ id: 11, sender: "gpt", kind: "chat", content: "Only GPT answered." }},
    ], null)[0];
    const soloPanels = C.buildRoundPanels(soloRound, "");
    if (soloPanels.length !== 1 || soloPanels[0].seat !== "gpt" || !soloPanels[0].solo) throw Error("solo panel rule failed");

    // Three AIs without summary -> fixed order Claude, Gemini, GPT, Host with Summarise
    const triRound = C.groupMessagesIntoRounds([
      {{ id: 20, sender: "zilla", kind: "chat", content: "Ask all" }},
      {{ id: 21, sender: "gpt", kind: "chat", content: "G" }},
      {{ id: 22, sender: "gemini", kind: "chat", content: "M" }},
      {{ id: 23, sender: "claude", kind: "chat", content: "C" }},
    ], null)[0];
    const triPanels = C.buildRoundPanels(triRound, "");
    if (triPanels.map(p => p.seat).join(",") !== "claude,gemini,gpt,host") throw Error("fixed order failed");
    if (triPanels[3].fullText !== "All three answered." || !triPanels[3].needsSummariseButton) throw Error("host fallback failed");

    // 3. Who is big when two stream
    const lt = C.createEmptyLiveTurn();
    lt.active = true;
    lt.streamQueue.push("claude");
    if (C.determineBigAgent(lt) !== "claude") throw Error("claude should be big first");
    lt.streamQueue.push("gpt");
    if (C.determineBigAgent(lt) !== "claude") throw Error("claude must stay big while still streaming");
    lt.done.add("claude");
    lt.streamQueue = lt.streamQueue.filter(a => a !== "claude");
    if (C.determineBigAgent(lt) !== "gpt") throw Error("gpt should become big after claude finishes");
    lt.done.add("gpt");
    lt.streamQueue = [];
    if (C.determineBigAgent(lt) !== null) throw Error("no AI should be big when all done");

    console.log("OK");
    """
    res = subprocess.run([node, "-e", js_script], capture_output=True, text=True, check=True)
    assert res.stdout.strip() == "OK"


def test_comic_view_browser(tmp_path: Path) -> None:
    browser = next(
        (
            p
            for p in [
                shutil.which("google-chrome"),
                shutil.which("chromium"),
                "C:/Program Files/Google/Chrome/Application/chrome.exe",
                "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
            ]
            if p and Path(p).exists()
        ),
        None,
    )
    if not browser or not shutil.which("node"):
        pytest.skip("Browser tests require Chrome/Edge and Node")

    db = Database(tmp_path / "comic.db")
    folder = tmp_path / "TeamTest"
    folder.mkdir()
    (folder / "readme.md").write_text("# Team Test\nSample project doc.\n", encoding="utf-8")
    db.create_project("Team Test", str(folder), [], "Test comic view")

    gates = {
        "claude_started": threading.Event(),
        "gpt_started": threading.Event(),
        "release_claude": threading.Event(),
        "release_gpt": threading.Event(),
    }

    adapters = {a: ComicTestAdapter(a) for a in ("claude", "gemini", "gpt")}
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    chat_pool = ChatSessionPool(
        gpt_mode="codex",
        worker_factory=lambda a, m, s: StaggeredComicWorker(a, m, gates),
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

    # Test-only gate control routes on this ephemeral test app (never in production app!)
    @app.post("/_test/gates/reset")
    def _reset_gates():
        for ev in gates.values():
            ev.clear()
        return {"ok": True}

    @app.post("/_test/gates/release/{name}")
    def _release_gate(name: str):
        key = name if name in gates else f"release_{name}"
        if key in gates:
            gates[key].set()
        return {"ok": True}

    @app.get("/_test/gates/status")
    def _gate_status():
        return {k: v.is_set() for k, v in gates.items()}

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
                time.sleep(0.025)
            assert server.started
            cmd = ["node", str(Path(__file__).with_suffix(".js")), browser, str(tmp_path / "chrome"), url]
            shot_dir = os.environ.get("SPLITDECK_COMIC_SHOT_DIR", "").strip()
            if shot_dir:
                cmd.append(shot_dir)
            subprocess.run(cmd, check=True, timeout=150)
        finally:
            for ev in gates.values():
                ev.set()
            server.should_exit = True
            chat_pool.close_all()
            thread.join(5)
