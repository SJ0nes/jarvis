---
name: run-checks
description: Run Jarvis's checks (hook tests, type check, lint, unit tests) and report what passed. Use when asked to run the tests, check nothing is broken, verify a change, or before committing.
---

# Running the checks

Run them one at a time, in this order, from the repo root. Stop at the first failing step only if later steps depend on it.

| Step | Command | Exists from |
| --- | --- | --- |
| Commit-guard tests | `py -3 .claude/hooks/test_check_secrets.py` | Now |
| Type check | `npm run typecheck` | Once `package.json` exists |
| Lint | `npm run lint` | Once `package.json` exists |
| Unit tests | `npm test` | Once `package.json` exists |

A step whose command does not exist yet is reported as "not set up", never as passed.

## Keep the output small

Test output is read into context and paid for. Pipe long output through a filter so only failures come back, for example:

```
npm test 2>&1 | Select-String -Pattern "fail|error|not ok" -Context 0,3 | Select-Object -First 40
```

If a step fails, read the full output for that step only.

## Report

One line per step: passed, failed (with the count and the first decisive error line, quoted exactly), or not set up. Hand bigger test runs to the `test-runner` agent so the lead never reads them.
