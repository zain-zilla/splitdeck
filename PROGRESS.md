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

## Next
Handoff

## Open problems
Browser rounds and Comic exited unsuccessfully. Chrome exited early in both Settings browser tests. Code Room recorded zero expected mock voice calls. File boundary test hit Windows access denied. Usage panel process cleanup reported six PIDs. Live verification incomplete.

## Tests
Full pytest run including Settings (600 s limit) completed in 155 s. 211 passed, 7 failed, 1 warning. Settings assets and helper tests passed.
Focused simulated checks passed for the requested file and no-match web path.
One live Files + Web request with a sample budget and notes in a temporary project timed out in Claude's file step after 45 s. No live search or final answer.
