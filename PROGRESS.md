# SplitDeck | feat/living-host

## Done
1. Restore the moving hood backlight
2. Skip zero-size logos and recover after a failed frame
3. Style the search confirmation and keep useful fallback keywords
4. Show the current research stage in the agent boxes
5. Separate project file labels from web answers and speech
6. Expand safe file context and support requested files and web-only fallback
7. Put faces below the equal-height More buttons
8. Merge Settings into living host and hide duplicate More controls

## Small round
1. Hide the List header Settings button below 1000px
2. Exercise Look and Reading through Settings and verify live switches
3. Use a safe README fallback for Files without Web
4. Separate file requests from answer text, summaries and speech

## Tests
Full pytest run completed in 154.95 seconds with 213 passed, 7 failed and 1 warning. Both new regression tests passed. Node syntax checks passed for all five edited browser scripts.

## Next
Claude to rerun the following tests outside this sandbox. Also verify the Reading and Read Along interactions in a real browser.

## Open problems
The same seven tests failed as in the previous sandbox run.

- tests/test_browser_rounds.py::test_browser_rounds and tests/test_comic_view.py::test_comic_view_browser returned nonzero Node exits.
- tests/test_settings_page.py::test_settings_sections_and_one_truth_browser and tests/test_settings_page.py::test_settings_without_open_project_and_missing_voice_key reported early Chrome exits (4294930433).
- tests/test_c1.py::test_file_boundary_and_size hit Windows access denied.
- tests/test_code_room.py::test_code_room_browser_laptop observed zero mock voice calls, expected one.
- tests/test_usage_panel.py::test_windows_codex_cmd_refresh_reaps_only_its_tree reported six process IDs remaining.

## Batch 3A step 1 - Explain voice fallback and clean up search and List
- Done. Added playback notices, monthly warning, Voice shortcut, Alien Search colour, newest List position, keyword filtering and session-only Claude default style.
- Tests. Three Node syntax checks and research_file_budget_and_fallback passed.
- Next. Smart strength.
- Open. Browser checks in step 4. Live voice and Claude excluded.

## Batch 3A step 2 - Choose Auto strength from job, project and known usage
- Done. Saved project mode, level and reason, wired catalog choices and one-step Stronger retries for Auto answers. Kept manual mappings and @opus.
- Tests. 14 model and catalog tests passed after updating obsolete Auto expectations. Four JS syntax checks passed.
- Next. Pre-send hints.
- Open. Full rule matrix and layout checks in step 4.

## Batch 3A step 3 - Show optional usage hints above Send
- Done. Used known five-hour and weekly balances, explicit switch buttons, hourly suppression and Settings switch.
- Tests. Both JavaScript syntax checks and two Settings tests passed.
- Next. Rule matrix and browser checks.
- Open. Browser interactions pending.

## Batch 3A step 4 - Test strength rules, hints and playback across both themes
- Done. Added rule, catalog, API and Chrome tests. Fixed small Punk text, direct Voice settings navigation, local-month warning and sensitive coach explanations. Browser verified Play in List, Comic, Focus and coach, 90% warning, settings, hint cooldown and Stronger through High.
- Tests. 77 passed, 6 deselected and 2 warnings across smart strength, model, web, coach, usage and Settings suites. Fake responses only. Chrome measured new controls at 390, 829 and 1366 px in Punk and Alien. No tests failed to start.
- Next. Claude or Gemini review. Stop here before 3B.
- Open. No live provider verification or full suite. Excluded fixture tests involving dotenv files (test_use_with_my_files_requires_file_name_and_lists_12_newest_safe_files, test_host_defaults_to_coach12_my_voice_uses_env_id_and_cache_distinguishes_all_choices, test_only_api_key_needed_for_host_and_coach_and_fallbacks_work, test_settings_sections_and_one_truth_browser, test_settings_without_open_project_and_missing_voice_key) and unrelated test_windows_codex_cmd_refresh_reaps_only_its_tree. Manual model and effort flags preserved. Claude gets the session-only default style option.

## Batch 3A step small round 1 - Narrow High to sensitive requests in chat and work
- Done. Restricted risky terms, kept merge checks High and restored Low coach starts. Added all eight examples.
- Tests. 48 matrix and coach cases passed.
- Next. Point 2.
- Open. None.

## Batch 3A step small round 2 - Use a quiet outlined Stronger action
- Done. Removed the filled style. Kept a 44 px target after Files and Read all, including List and Focus.
- Tests. Node syntax passed. Browser checks in point 6.
- Next. Point 3.
- Open. None.

## Batch 3A step small round 3 - Keep Auto visible and show the model on List answers
- Done. Show the last Auto level separately in List and Settings. List answers include the reported model. Added precise picker and answer assertions.
- Tests. Syntax passed. Browser rounds found the fixture already ran Plan. Updated both expectations to Medium, rerun in full suite.
- Next. Point 4.
- Open. Confirm browser rounds in point 6.

## Batch 3A step small round 4 - Open phone Settings at the section list except for Change limit
- Done. Added an explicit direct option for the Voice shortcut. Phone tests navigate the list.
- Tests. Three Node syntax checks passed. Phone checks in full suite.
- Next. Point 5.
- Open. None.

## Batch 3A step small round 5 - Pin Claude to Haiku or Sonnet when catalog entries are absent
- Done. Low selects Haiku, Medium and High select Sonnet. Only pass High effort if supported.
- Tests. All four targeted catalog and override tests passed.
- Next. Point 6.
- Open. None.

## Batch 3A step small round 6 - Apply the supplied robot mouth patch and verify voice motion
- Done. Applied robot-mouth.patch unchanged, blob 99fac33. Chrome verified Comic, List, Focus and reader in Punk and Alien with simulated paid audio levels and Windows speech boundaries, resting mouth and Calm. The full run also exposed a small Settings checkbox, now 44 px with 16 px text in point 4.
- Tests. Full pytest rerun in 370.96 seconds, 272 passed, 1 failed, 2 warnings. All 273 started. Browser rounds, Settings and smart browser passed. Dummy dotenv fixtures and metadata stayed in memory, external connections blocked. No live voice providers.
- Next. Stop for Claude.
- Open. Claude to rerun tests/test_code_room.py::test_code_room_browser_laptop. The 1,000-line edit took 295.8 ms against the unchanged 250 ms limit.

## Batch 3B step 1 - Reserve workers per AI and link replies to their questions
- Done. Added atomic AI and folder reservations, per-job cancellation and status, saved recipients and question IDs, and filtered prompts with fixed message cutoffs. Updated the old conflict wording assertion.
- Next. Independent send controls.
- Open. Concurrency scenarios and browser verification in step 5.
- Tests. 85 passed initially, then 30 passed including all three initial failures after updating the expected 409 wording and correcting the in-memory fixture harness. Fake workers only.

## Batch 3B step 2 - Keep the composer available for each free AI
- Done. Tracked local requests and server reservations, preserved per-project drafts and the selected recipient, added busy hints and scoped search cancellation. Comic and Focus use question IDs. Browser helpers now wait on local requests.
- Next. Build List lanes and completion cues.
- Open. Verify two windows, parallel replies and the new layout in step 5.
- Tests. 8 browser rounds and UI tests passed. Node syntax passed for app, Comic and Focus.

## Batch 3B step 3 - Show each AI in its own List lane
- Done. Added independent lane scrolling, compact tabs and unread dots, editable six-word job titles, level, timing and Stop. Limited eye movement to workers and queued short local voice cues when voice is enabled and typing has paused.
- Next. Code room timing test and Smart strength cases.
- Open. Parallel browser interactions in step 5. Chat titles persist with their question. Workflow renames last for the active run.
- Tests. Chrome verified lane count, readable controls and available reply space at 390, 829 and 1366 px in both looks. Smart browser, Comic and both browser rounds tests passed after layout and project-switch fixes.

## Batch 3B step 4 - Measure typical Code room typing and flag destructive requests as High
- Done. Separated the first edit from the median of 15 further edits. Added High for removing an old database, wiping a laptop and force pushing to main.
- Next. Exercise parallel jobs and run all tests.
- Open. No Code room application changes.
- Tests. 51 passed, including the laptop browser test with 500 ms and 100 ms limits.

## Batch 3B step 5 - Verify concurrent jobs, cancellation, restart and folder isolation
- Done. Added fake-worker tests for three concurrent jobs, a blocked retry during shutdown, atomic group reservations, project-local Stop all, per-member Stop, independent histories, interleaved notes, rename, restart and two builders in one folder. Chrome checked a second browsing context, drafts, view changes, compact tabs, dots and queued host lines. Coach now waits for actual worker ownership and exit in its test.
- Next. Stop here for Claude or Gemini review.
- Open. One Starlette TestClient deprecation warning about httpx. No live providers tested. Split it, side view, OK box and Relay remain outside this batch.
- Tests. First full run 280 passed and 2 failed. Both passed in isolation. After synchronizing Coach checks and creating the shared builder folder explicitly, the final full run passed all 282 in 341.78 s, 1 warning, no skips or startup failures. Timed runs used fake workers, local connections and in-memory dummy dotenv fixtures.

## Batch 4A - Live mode, hold to talk (built by Claude)
- Done. `app/ears_worker.py` is a separate program with the speech model, `app/ears.py` starts, watches and stops it. `static/live.js` and `live.css` are the view. Spoken questions go through the normal chat with `spoken: true`: one AI, short answer, no files, no web, level Low unless the words sound risky.
- The button is a microphone next to the message box, so it is there at every width. The note had asked for a button in the header, but the header is full at 829 px.
- The host says the first full sentence at once and the rest after it.
- Next. Real try with the real model, microphone and AIs. Then a check by Codex.
- Open. Hands-free, three AIs at once and own voices per AI are not in here. The time to the first sound with real AIs is not measured yet, goal under 2 seconds.
- Tests. 24 server tests and one browser test (fake ears, tone instead of a microphone, fake AIs). Full run in the cloud: all pass except the Linux-only one and three that need files that were not copied there.
