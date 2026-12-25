# SplitDeck (Claude + Gemini + GPT) — Local Multi-Agent Cockpit (v0.2 Part A)

A local web cockpit and desktop app window where **Claude Code CLI (`claude`)**, **Antigravity CLI (`agy` / Gemini)**, **OpenAI Codex CLI (`codex` / GPT)**, and **you** work on one project together — running on your existing subscriptions (**no API bill**, never passing API keys).

> **Credit:** Delta-only turns, `MISSING` cards, scripted `/new`, and the 1-key `F` fix loop were inspired by *Trio* by **Nethma Peiris** (add link here). SplitDeck is an independent Windows-first **Claude + Gemini + GPT** implementation by ZAINSHAZ (Builds for Anomalies).

Built with **FastAPI + SQLite + plain JavaScript**.

## What SplitDeck does
- **Unified adapter layer + 3 seats:** Claude (`claude`), Gemini (`agy`), and GPT (`codex exec --json --sandbox read-only|workspace-write`) behind one `send(prompt, role, mode)` interface. API key env vars are stripped so CLIs always use your subscription logins.
- **Safe `GPT_MODE` toggle (`fake` | `codex`, default `fake`):** `FakeGPT` gives canned offline replies clearly tagged **`FAKE GPT`** and **never counts toward `SAFE TO MERGE`** on real projects (gate stays closed with `"GPT check not done"`). Switch to `GPT_MODE=codex` once signed in via `codex login`.
- **Editable roles + self-check warning:** Per-project `planner`, `builder`, `checker_1`, `checker_2`, and `speaker` editable in the UI. New project defaults: `planner = claude`, `builder = gemini`, `checker_1 = claude`, `checker_2 = gpt`, `speaker = gemini`. Existing v0.1 projects keep their v0.1 roles during migration (with a dated `splitdeck.db.bak-YYYY-MM-DD` backup made first). Picking the same AI as builder and checker shows `"This AI is checking its own work"`.
- **2-of-2 fail-closed merge gate:** `SAFE TO MERGE` passes only if **every** enabled real checker outputs the exact `SAFE TO MERGE` verdict line. Disagreements show side by side; pressing **`F`** sends all checker reviews to the builder and re-checks.
- **Talk to all 3 + Speaker summary:** Messages with no `@name` go to `@all` (Claude, Gemini, GPT in parallel, read-only), or target `@claude`, `@gemini`, `@gpt`, or `@note`. After `@all`, your chosen **Speaker** writes a short structured summary (what each said, where they disagree, what was decided — or `"nothing decided yet"`, and what you need to do) as its own step ready for voice later. If one AI or the speaker fails, the other answers still show.
- **One desktop app window (no Electron):** Installable PWA (`manifest.webmanifest` + network-first `sw.js` that never caches `/api/`) plus a one-double-click `Start SplitDeck.bat` / `Start SplitDeck.ps1` launcher.
- **All v0.1 features preserved:** scripted `/new` (0 tokens), Plan → Check → Approve gate, SQLite delta-only cursors per model, `% context saved` + prompt-cache panel (`/map`), auto model sizing, `MISSING` cards, 1-key `F` fix loop, and folder-boundary + secrets guards enforced on every adapter.

## One double-click launch (desktop window)
Double-click **`Start SplitDeck.bat`** (or run `.\Start SplitDeck.ps1`).
- If port `8765` is free, it starts the server with `.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8765` and opens SplitDeck in its own Edge app window.
- If port `8765` is already busy, it calls `/api/health` first and only opens the window if SplitDeck is really running there.

## Run locally (PowerShell)
```powershell
cd C:\ai-stack\splitdeck
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8765
```
To use your real Codex CLI (ChatGPT login) instead of FakeGPT:
```powershell
$env:GPT_MODE = "codex"
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8765
```
Then open **http://127.0.0.1:8765** (or install it as an app from Edge/Chrome's address bar).

## Optional voice & custom sounds
- **Voice (ElevenLabs `eleven_v4` or free local Windows voice):** Copy `.env.example` to `.env` and add `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` (optional `ELEVENLABS_MODEL_ID`, default `eleven_v4`). SplitDeck reads `.env` on each voice request (no restart needed) and falls back to your browser's local Windows voice when `.env` is empty. Open the **Sound** button in the top bar for voice toggle, volume, monthly character limit (default 20,000), and "What I read".
- **Custom sound files:** SplitDeck generates gentle alien tones with Web Audio by default. To replace any sound with your own `.wav` file, drop files into `static/sounds/` with these exact names:
  - `static/sounds/sent.wav` — message sent
  - `static/sounds/reply_claude.wav` — Claude replied
  - `static/sounds/reply_gemini.wav` — Gemini replied
  - `static/sounds/reply_gpt.wav` — GPT replied
  - `static/sounds/all_done.wav` — `@all` round finished
  - `static/sounds/approve.wav` — Approve card ready
  - `static/sounds/error.wav` — error or refused model

## Run tests
```powershell
cd C:\ai-stack\splitdeck
.\.venv\Scripts\python.exe -m pytest -v
```
*(Always use `.\.venv\Scripts\python.exe -m pytest` and `-m uvicorn` rather than `.exe` shortcuts in `.venv\Scripts`.)*
