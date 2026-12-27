# SplitDeck · Pass work on

## Step 1 of 4

- Done — Added server-owned drafts and stripped the private [[JOB]] JSON block from stored answers and streaming output. Only unassisted chat can suggest work.
- Next — Dispatch and queue jobs with explicit confirmation.
- Open — No launch controls yet.
- Tests — 17 job-card checks and 53 existing share and auto-web checks passed with fakes.

## Step 2 of 4

- Done — Added one-shot read-only jobs, separate editing and confirmation, one cancellable waiting slot per AI, split jobs and explicit result returns. Restart reopens queued drafts without sending.
- Next — Handovers and usage hints.
- Open — Interface pending.
- Tests — 31 passed across card and parallel lane tests, including simultaneous presses, Stop and withdrawal.

## Step 3 of 4

- Done — Built handover notes locally and extended the existing usage hint and Settings toggle. Ranked by the lower balance then the other window. Required both windows for a handover target, checked expiry and capped each chain at two.
- Next — Card controls and screen checks.
- Open — If no AI has two known balances above the threshold, no handover is suggested.
- Tests — 42 card, handover, lane and usage checks passed. 56 smart-strength and hint checks passed.

## Step 4 of 4 · Finished by Claude (27 Dec)
- Done · Cards in Comic, List and Focus. In Comic one arrow next to play instead of two buttons in each bubble. "Split into three" sits inside the card.
- Fixed · After a fast job the Comic page still said "Nothing from GPT".
