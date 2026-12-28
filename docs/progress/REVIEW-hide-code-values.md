# Review of hide_code_values

**Broken. Stop before demo mode.** Reviewed main at `2443519`. All values below are invented. No prompt was sent. No application code changed.

## 1. A closing quote can expose a password and hide the check

In `okbox/ok_box.py:22,55-60,68`, the closing-quote guard only runs for a one-character match. When another quote follows, the regex can treat the code between them as a string. The reviewer loses the condition and sees the credential.

Input for **closing quote before token** and the resulting line in both the diff and the full file

```python
if value.startswith("secret:") or token == "DUMMY-42!": run()
if value.startswith("secret:[hidden]DUMMY-42!": run()
```

**Closing quote before allowed** also loses ordinary code. In `if value.startswith("secret:") and allowed("admin"): run()`, the reviewer sees `if value.startswith("secret:[hidden]admin"): run()`.

Smallest safe fix is to detect closing quotes before accepting a whole match. Skip the closing quote and resume scanning before the next expression. Stop review if the quote boundary is uncertain.

## 2. Fixed words inside an f-string format specifier stay visible

**Format specifier** at `okbox/ok_box.py:62-66` keeps everything between braces. With `from datetime import date`, the following expression produces exactly the dummy password. The whole line survives unchanged.

```python
password = f"{date.today():DUMMY-42!}"
```

Stop review for unsupported format specifiers until the parser can separate literal format text from executable expressions.

## 3. Parentheses and adjacent literals bypass masking

In `okbox/ok_box.py:18-22,59-60,68-73`, the matcher expects an immediate quote or string prefix and handles only the first string. Both examples leave the dummy value visible.

- **Parenthesized password** — `password = ("DUMMY-42!")`
- **Adjacent API key literal** — `api_key = f"{prefix}" "DUMMY-42!"`

Recognize wrapped literals and adjacent string tokens in sensitive assignments. Stop on ambiguous cases and preserve ordinary calls and expressions.

## How to repeat

Use the `review_text` helper at `tests/test_merge_round2.py:20-24` with each input above. For each credential, assert that the returned body excludes `DUMMY-42!` or the review stops safely. For the ordinary condition, assert the body contains `allowed("admin")` twice. Add these cases to that test file when fixing.

I ran 10 local Python 3.12 probes. I loaded the original evidence functions from `app/merge_checks.py` with Python's AST module, supplied the Git diff and file bytes in memory, and used the real masker and `contains_secret_material`. All inputs compiled. All four credential failures survived the final guard at `app/merge_checks.py:163-179` twice. After approval, `check` includes that body in the reviewer prompt at lines 200-216.

**5 failed** as named above. **5 passed** for a plain quoted password, an f-string with a literal and an executable call, a lone closing quote, a sort lambda, and a doubled-brace f-string that safely stopped review.

No full pytest run, live AI call, native approval, browser test or demo work. The requested safety stop applies. The accepted JavaScript backtick limitation is separate from these Python failures.

## Recheck of main at `9604cd1`

**Stop before demo mode.** All 10 original cases passed, including the five previous failures. Of 10 new cases, 6 passed and 4 exposed plain credentials. Total 16 passed and 4 failed.

I repeated the Python 3.12 in-memory evidence check described above with the new `hide_code_line` and its actual cross-line state in `app/merge_checks.py:162-181`. Each input compiled. In each failure the dummy credential appeared **twice**, once in the diff and once in the full file. The final guard did not stop review. Nothing was sent.

### Four failures to reproduce

Use each snippet separately with `review_text` in `tests/test_merge_round2.py:20-24`. Expect no `DUMMY-42!` in the returned body or a safe stop. All line references below are in `okbox/ok_box.py` at `9604cd1`.

**1. Comment after an opening parenthesis** (lines 123-135, 162-163). The comment returns `None`, losing the open parenthesis. Preserve the pending value across a comment while the grouping is open.

```python
api_key = (  # local fallback
    "DUMMY-42!"
)
```

**2. Tuple assignment without a space before the equals sign** (lines 53, 134, 190-191). The multiple-assignment pattern requires whitespace before `=`. Only the username gets masked. Allow zero spaces before the assignment operator while still excluding comparisons.

```python
user, password="bob", "DUMMY-42!"
```

**3. Space before a closing bracket** (lines 24-25, 164). The field pattern needs the bracket immediately after the quote. Allow horizontal whitespace before the closing bracket.

```python
settings[ "api_key" ] = "DUMMY-42!"
```

**4. Multiline getenv default** (lines 20, 25, 162-169). The recognized call and the field name must match on one line. Carry a pending `getenv(` through the field name and comma, then mask the default. This is a known standard-library call.

```python
auth = os.getenv(
    "PASSWORD",
    "DUMMY-42!"
)
```

### Six new passes

The dummy value was absent in both copies for each of these inputs, shown here as Python strings with escaped newlines.

```python
'password = (\n    "DUMMY-42!"\n)'
'cfg = {"password":\n    "DUMMY-42!"}'
'password = \\\n    "DUMMY-42!"'
'if (token ==\n    "DUMMY-42!"): run()'
'password = (\n    f"{prefix}"\n    "DUMMY-42!"\n)'
'token = f"{item.code:>10}" if enabled else "DUMMY-42!"'
```

No application changes, full test suite, browser work or demo steps. The four failures are outside the accepted limits.

## Recheck on 553437c — Calm start and a second net for secrets

**No leaks in 30 probes.** All four failures above are fixed. The previous 20 and 10 new Python samples went through the imported `app.merge_checks.evidence` in Python 3.12, including both the AST and line checks. Only Git output and file bytes were supplied in memory. I checked both the added diff and full file. No request was sent.

29 exact expectations passed. One old expectation, doubled braces in `token = f"{{DUMMY-42!}}"`, expected review to stop. Instead, both copies now read `token = f"[hidden]"`. This is safe. A test requiring an exception should also accept a completely masked result.

All 10 new inputs hid the dummy value. They covered a multiline keyword-only default, a commented attribute assignment, nested unpacking, a conditional fallback, reversed password comparison, multiline setdefault, indexing a list literal, a multiline dict keyword, assignment through os.environ and reversed API key comparison with a second condition. No new blocker. Continuing demo work separately.
