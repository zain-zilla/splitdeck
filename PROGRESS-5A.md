# SplitDeck 5A

## 1 · Port the OK box and authenticate native mouse decisions
- Done · Ported kit, per-start local key, two-way proof, mouse-only confirm, last 50 answers and redaction.
- Next · Launcher, setup, badge and SplitDeck approvals.
- Open · Like the kit, this cannot protect against a process with full user access to files or mouse input. Redaction is pattern based.
- Tests · 13 passed in okbox, ephemeral ports. Settings test moves to step 2 with generated snippets.

## 2 · Connect SplitDeck approvals and show copy-only app setup
- Done · Launcher reuses the port, status and focus only, Calm-aware chime, settings snippets and native gate on build and folder approvals.
- Next · Isolated Git previews, tests and independent checks.
- Open · Browser layout verification in step 5. Existing workflow tests that simulate clicking Approve need a fake window.
- Tests · 8 passed (setup, closed window, launcher and PWA), Node syntax passed.

## 3 · Inspect local branches and check a temporary merge
- Done · Fetch-only source, fixed Git arguments, isolated main plus branch, timeouts and child process cleanup, blocked paths, test counts, known failures with reasons, read-only independent review pinned to the commit. Tests and sending a diff also require native permission.
- Next · Bind checks to the project and implement merge, push and undo.
- Open · Supported commands are pytest, unittest and npm test. Output formats vary for npm. A temporary clone is not a security sandbox.
- Tests · 13 passed in tests/test_merge_gate.py using local temporary clones and stub AIs.

## 4 and 5 · Finished by Claude (27 Dec)
- Done · Panel, undo, push, long steps that survive a closed page, OK box starts by itself with the launcher or from the project list, Windows line endings and clones of another user, plain words after a power cut, readable fonts.
- Tests · tests/test_merge_attack.py tries every address without a press. Nothing merges, pushes, undoes or builds.
- Open · Real press on Windows, push with the Windows sign-in.

## Safety fixes (28 Dec)
- Done. A second AI attacked the merge code and found five holes. Claude repeated them, found more, and Codex fixed them in two rounds. Claude attacked the result again.
- Fixed. Undo never overwrites local files. Only the checked files can land. A stopped merge keeps new work. Half answers and any NO PASS never open the merge. Values are hidden, code stays visible to the checker. Pictures are named, not blocked.
- Fixed by Claude in the last round: f-strings and closing quotes no longer stop the check. A second AI has not looked at this part yet.
- Open. A secret in a JavaScript backtick text is only found when it looks like a known key.
