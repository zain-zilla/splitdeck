# SplitDeck (Claude + Gemini) — Local Multi-Agent Cockpit (v0.1)

A local web cockpit where **Claude Code CLI (`claude`)**, **Antigravity CLI (`agy` / Gemini)**, and **you** work on one project together — running on your existing subscriptions (**no API bill**).

> **Credit:** Delta-only turns, `MISSING` cards, scripted `/new`, and the 1-key `F` fix loop were inspired by a LinkedIn post showcasing *Trio* (credit placeholder — add author name/link before publishing). SplitDeck is an independent Windows-first **Claude + Gemini** implementation by ZAINSHAZ (Builds for Anomalies).

Built with **FastAPI + SQLite + plain JavaScript**.

## What v0.1 does
- **Scripted `/new` (0 tokens):** asks project name, project folder, optional extra folders, and brief.
- **Plan → Gemini Check → Approve gate:** Claude plans (`--permission-mode plan`), Gemini checks (`agy --mode plan --disable-slash-commands`), and **nothing edits a file until you click Approve**.
- **Delta-only turns:** SQLite tracks each model's `last_seen_msg_id` cursor so each turn sends **only unseen messages** and logs real `% context saved` vs full-history resend.
- **Auto model sizing:** Claude picks `haiku` for short turns, `sonnet` for builds/plans, and `opus` only if you write `@opus`.
- **Prompt-cache tracking:** Claude uses `--resume <session_id>` and `--output-format json` so real prompt-cache hit rates appear in `/map`.
- **1-key `F` fix loop:** press **`F`** after a review to send Gemini's findings straight back to Claude, then auto re-check with Gemini.
- **`MISSING` cards:** models emit `MISSING: <question>` instead of guessing prices, addresses, hours, or facts; you fill the card and it flows into the next delta turn.
- **Parallel chat (`@both`):** ask Claude and Gemini at the same time in read-only mode.
- **Folder-boundary + secrets guard:** blocks `.env`/keys/secrets and requires explicit approval for paths outside the project folder.

## Run locally
```powershell
cd C:\ai-stack\splitdeck
.\.venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8765
```
Then open **http://127.0.0.1:8765**.

## Run tests
```powershell
cd C:\ai-stack\splitdeck
.\.venv\Scripts\pytest.exe -v
```
