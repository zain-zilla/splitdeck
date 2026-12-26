# Settings Page Progress (`feat/settings-page`)

Branch: `feat/settings-page` created from `main` (`8090f2c`) in `C:\ai-stack\splitdeck-code`.
Nothing was modified in `C:\ai-stack\splitdeck`. No merge or push performed.

## Done

All 5 steps of `SplitDeck batch 2B - settings page.md` are implemented and committed (1 commit per step):

1. **`12793fd` — Step 1 (Shell & triggers):**
   - Full-page `#settingsView` overlay in `static/settings.js` + `static/settings.css` matching `Settings_page.png` and `settings_example.html` in Alien and Punk looks.
   - 7-section navigation (`Look`, `Voice and sound`, `Reading`, `The three AIs`, `Web and files`, `Code room`, `Help`), single active section pane, 700px responsive split/stack behavior (`Back` hidden while list shows on `<700px`), remembered section in `splitdeck.settings.section`.
   - `#btnSettings` in List header + `#comicMoreSettings` as first item in Comic `More`; List header hides `#btnSound` and `#btnReading` via CSS so the header stays on one line.
   - Capture-phase `Escape`/Close handling preserving composer draft and active voice/answers, with visible focus restore fallback.
   - `static/index.html` changed by **only 2 lines** (`settings.css` and `settings.js`).

2. **`dd2ec06` — Step 2 (One-truth binding engine):**
   - Live mirroring between Settings and real controls in both directions (`input`/`change`/`click` + `MutationObserver`).
   - Missing real controls are cleanly hidden with zero errors.
   - Created `tests/test_settings_page.py` and `tests/test_settings_page.js`.

3. **`68748f6` — Step 3 (All 7 sections):**
   - Look (Punk/Alien picture cards, Hood/Robot, Comic/List, Calm).
   - Voice and sound (all voice/coach/sound controls, free local Windows `speechSynthesis` Try it button that never calls `/api/voice/speak`, monthly voice limit + Used so far).
   - Reading (live `.st-paper` preview using real CSS reading vars, all reading buttons, Read along, Back to normal).
   - The three AIs (Claude/Gemini/GPT cards with orb icons, honest `"Log in again"` only when known, percent bar / `"not known"`, model picker button opening `#modelPickerPanel` visibly on top of Settings, locked with `"Open a project first"` when no project open, `Check now` calling `/api/usage` only).
   - Web and files (Files, Web, static rule `"No AI ever gets your files and the web at the same time."`; missing controls `#toolsMaster` and `#trustSearch` hidden cleanly — see below).
   - Code room (Practice folder, Text size `Small`=15 / `Normal`=17 / `Big`=21, Open button).
   - Help (stuck tip, `claude auth login`, Voice key `"Found"`/`"Not found"` without ever revealing the key or showing an input, Version from `/api/health`).

4. **`90a493a` — Step 4 (Code room folder guard & sync):**
   - Minimal hooks in `static/code-room.js` to sync `splitdeck.codeRoom.fontSize` / `splitdeck.codeRoom.folder` on enter and expose unsaved-code helpers (`hasUnsavedCode`, `saveUnsavedCode`, `discardUnsavedCode`, `applyExternalFolder`, `applyExternalFontSize`).
   - Practice folder saves only on Save/Enter, validates via `GET /api/code/files?folder=...` with `X-SplitDeck-Code-Token`, keeps old folder on refusal (`..`, `.env`, secret paths), and prompts inline before switching if Code room has unsaved edits.

5. **`2fc8321` — Step 5 (Readability, contrast, 6-size tap matrix & visual polish):**
   - Verified in real Chrome (`tests/test_settings_page.py`: **4 passed in 22.06s**), including Node pure-helper unit tests and full **6 viewports (`390x780`, `700x900`, `829x1036`, `907x1053`, `1366x768`, `1920x1000`) × 2 looks (`alien`, `punk`) × 7 sections** audit (fonts, >=16px, zero italics, exact 7 section colors, >=4.5:1 contrast, ARIA switches + keyboard Space, >=44px controls, uncovered `elementFromPoint` taps, no outer scroll/overflow).
   - Fixed Punk/Alien picture card grid stretching, range input font size, Code room folder input+Save layout, and focus restore when reopening or switching Comic/List.
   - Earlier verified in real Chrome after Step 4: `tests/test_top_logo.py` (2 passed) and `tests/test_code_room.py` (9 passed).

## Hidden Rows (Real Controls Not Yet Added)

In `Web and files`, these two rows are intentionally hidden because their real controls are not in `static/index.html` yet (Codex branch):
- **Use tools** -> waiting for `#toolsMaster`
- **Ask before a search** -> waiting for `#trustSearch` (inverted binding already implemented and tested via DOM injection in `tests/test_settings_page.js`)

## Not Done

- **Full test suite (`pytest`)** was stopped early at user request so Claude can run it.
  - Note: Run browser tests outside any sandbox that blocks Chrome crashpad, using `C:\ai-stack\splitdeck\.venv\Scripts\python.exe -m pytest -v`.

## Open Problems

- None known in the Settings page implementation or `tests/test_settings_page.py` (4/4 passing).
- Changed files on `feat/settings-page` (besides this `PROGRESS.md`):
  - `static/index.html` (2 lines only)
  - `static/settings.css`
  - `static/settings.js`
  - `static/code-room.js`
  - `tests/test_settings_page.js`
  - `tests/test_settings_page.py`
  - No forbidden files were touched.
