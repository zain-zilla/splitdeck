# Demo progress

- Fresh clone at `C:\workspace\splitdeck-demo-2`, branch `feat/demo-mode` from `2443519`.
- **Stopped at the safety check.** Five of ten probes failed. Four exposed dummy credentials. See `REVIEW-hide-code-values.md`.
- Next step is to fix and recheck the masker before starting Job 2. All seven demo steps remain unstarted.


## Recheck on 9604cd1

- Rebased feat/demo-mode onto origin/main. The previous report commit is now 8173aad.
- All 10 original probes passed. Of 10 new probes, four leaked plain dummy values. See the recheck in REVIEW-hide-code-values.md.
- Stopped as directed. No application edits. All seven demo steps still pending.

## Main 553437c

- Rebased the two previous reports. All 30 masking probes safe, including one changed outcome. Starting the offline demo on port 8766.

- Added a standalone launcher, temporary SQLite story and a Python-only Git sample. Prepared checks cannot satisfy the real merge gate, so the story will end at Ready to merge. Next up are views and isolation tests.

- Six demo checks passed, including all six look/view combinations in Chrome. Verified Git fsck, original main, no-Git startup on a temporary port, and temporary folder cleanup. Port 8766 was occupied, so left the other process alone.
- Added replay of the actual countdown output and navigation through previous Comic answers. Final tests pending.

## Finished on feat/demo-mode

- Base `553437c`. Earlier reviews rebased to `441f855` and `5c23720`. Latest masking check `8c86e74`. Demo and tests `ab7052e`. No main app files changed.
- Double-click `Start SplitDeck demo.bat` once 127.0.0.1 port 8766 is available. Process 76088 held it at the last check. I verified the busy-port error and left that process alone. I could not verify a successful double-click or automatic browser launch. The Python entry point worked on a temporary port with Git absent from PATH. The local .venv is ignored.
- Full suite on Python 3.12 with the requirements installed in this clone took 18m32s. 582 passed, 3 failed, 1 skipped, 1 Starlette deprecation warning. A test-only guard blocked .env opens and ElevenLabs access, redirecting synthetic .env fixtures to .env.fixture under the temporary test directory.
- `test_offline_through_startup_story_and_restart` failed in the initial collection because Windows asyncio creates a local socket pair. The corrected guard allows loopback and rejects external connections. Passed on retry. Final demo suite 6/6 passed.
- `test_side_browser` failed the pointer drag assertion at tests/test_side_browser.js line 98. Passed in isolation.
- `test_comic_view_browser` failed twice. In tests/test_comic_view.js line 1197, Roadie's canvas changed between two captures in Calm mode. This runs the unchanged main app. Needs investigation.
- `test_work_folder_of_another_user` skipped because changing ownership requires Unix root. The combined results after individual retries are 584 passed, 1 failed and 1 skipped, not a second complete run.
- Headless Chrome tested Comic, List and Focus in both Punk and Ambient on loopback. Also checked all three starts, free typing, host switching, incremental replies, replay, reset, previous answers and narrow Focus. No external requests were observed.

### Story

1. Works — choose a starter or type a countdown request.
2. Works — Claude makes the job card. The arrow passes it to GPT.
3. Works — GPT writes countdown.py on studio-countdown. Git verified the sample history and clean worktree.
4. Works — two pass, test_stops_at_zero fails. Gemini shows the extra tick at −1.
5. Works — Fix it writes a second commit. All three pass, and playback stops at zero.
6. Works to Ready to merge only — the approved fallback. A prepared answer cannot pass the real merge guard. No native prompt or merge.
7. Works — unrelated text gets a suggestion and stays in the browser.

No merge or push. Send to Claude or Gemini for independent review.
