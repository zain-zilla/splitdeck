![SplitDeck](docs/logo.svg)

# SplitDeck



https://github.com/user-attachments/assets/857ff9a2-3aef-4640-b66a-db2552cf15f6

One window on my own laptop where Claude, Gemini and GPT work on the same project, check each other, and wait for my yes.



![SplitDeck with the host Roadie. Claude, Gemini, GPT and All 3 can be picked at the bottom.](docs/splitdeck.jpg)

**Try it in two minutes, without any AI login:** after the install below, double-click `Start SplitDeck demo.bat`. The answers are prepared, the code, the bug and the tests in it are real.

## The problem and my answer

Three AIs mean three windows, a lot of copy and paste, and nobody who checks the work. In SplitDeck they share one project and its history. Each one gets its own job, another one checks the result, and nothing lands without me.

It uses the AI command line tools I am already signed in to: `claude`, `agy` (Gemini) and `codex` (GPT). It is built with Python, FastAPI, SQLite and plain JavaScript, with no web framework in the page.

## What it does

- **Ask one or all three.** The answers stand side by side, with a short summary of where they agree and disagree.
- **A job for each AI.** Each one works in its own lane with its own stop button. I can pass a job on or split it.
- **Handover.** When an AI has less than 15% of its limit left, SplitDeck writes a summary for the next one. No AI is needed for that.
- **Live mode.** I hold a pedal and talk. My speech becomes text on my laptop, one AI answers, and an animated host says it. His hands follow his words.
- **Code room.** I write Python and run it with its tests. The AIs give hints, never the finished code.
- **Files and sources.** I can share pictures, PDFs and text, or ask about a saved note.
- **Merge and undo.** A branch is tested and checked in a temporary copy before it can go into `main`.

## How it works

```mermaid
flowchart LR
    Me --> SplitDeck
    SplitDeck --> Claude
    SplitDeck --> Gemini
    SplitDeck --> GPT
    Claude --> Check["Tests + a second AI"]
    Gemini --> Check
    GPT --> Check
    Check --> OK["OK box"]
    Me -->|"final yes"| OK
    OK --> Main["main"]
```

## What keeps it safe

![The OK box, a separate window over SplitDeck, asks before Gemini may change files.](docs/ok-box.jpg)

- **The final yes is a real mouse click in a separate window, the OK box.** Building, testing, merging, undoing and pushing all wait there. The web page cannot press it. Risky steps need two clicks.
- **A merge needs three things:** green tests, a clean `main`, and a clear PASS from an AI that did not build it.
- **Passwords and keys are hidden** before another AI checks a merge. If SplitDeck cannot tell one from normal code, it stops.
- **My files and the web stay apart.** An AI that reads my files does not get the web in the same step.
- **Undo is a new commit.** It is tried in a temporary copy first, and it never overwrites my unsaved work.
- **Only this computer can reach it.** It listens on `127.0.0.1` and refuses requests from other websites.

## How it was built

With the same three AIs. I decide what gets built, try every version by hand and do the merges. They write the code and review each other. One AI attacks what another one built, and the holes it finds become tests. There are more than 550 tests.

## Start it

You need Windows, Python 3.12 or newer, Git, and the three tools above, signed in. Without `codex`, a clearly marked stand-in answers for GPT.

```powershell
cd <your folder>\splitdeck
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
& ".\Start SplitDeck.bat"
```

For an icon on the desktop and in the Start menu:

```powershell
powershell -ExecutionPolicy Bypass -File ".\Start SplitDeck.ps1" -Shortcut
```

**Live mode** needs a speech model, about 2 GB, once: run `Set up live mode.ps1`.

**Voice** works with the free Windows voice. For better ones, copy `.env.example` to `.env` and add an ElevenLabs key and the IDs of your voices. There is a monthly limit in Settings, Voice and sound.

**Your own sounds:** put any of these in `static/sounds`: `sent.wav`, `reply_claude.wav`, `reply_gemini.wav`, `reply_gpt.wav`, `all_done.wav`, `approve.wav`, `error.wav`.

**Sources** reads notes from a folder with `04 Sources` in it. Set `SPLITDECK_NOTES` to your own notes folder.

## Run the tests

```powershell
.\.venv\Scripts\python.exe -m pytest
```

## What it cannot do yet

- It runs on Windows, on one computer, for one person.
- The OK box cannot stop a program that already controls the whole computer.
- Hiding secrets works by rules, so a very unusual one can slip through.
- The temporary copy for tests is not a security sandbox. Only test branches you trust.

## Licence

The code is under the [MIT License](LICENSE). The hosts, the logo, the pictures and the name are not, see [LICENSE-ARTWORK.md](LICENSE-ARTWORK.md). The fonts have their own licences.

## Credit

The idea of one local app where several AIs share a project comes from [Trio by Nethma Peiris](https://www.linkedin.com/feed/update/urn:li:activity:7535051016967458816/). Sending only what is new, the `MISSING` cards, the scripted `/new` and the `F` key for fixing were inspired by it too. SplitDeck is its own code by ZAINSHAZ (Builds for Anomalies).
