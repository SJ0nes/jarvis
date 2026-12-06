---
name: finish-change
description: Finish a change to Jarvis properly - test it, write it down, commit it, and say what the user must restart. Use after making a code change, when asked to commit, wrap up, or finish off.
---

# Finishing a change

A change is done when it is tested, written down where the next session will find it, and committed.

## 1. Test it

Use the `run-checks` skill. Do not commit with a failing check and a note to fix it later.

A new feature adds its events to events.ts and their measures to the daily review; `npm run check` fails on an event kind with no measure.

## 2. Write it down

What is always true goes in `CLAUDE.md`; what is true today goes in `docs/progress.md`; depth that only one kind of work needs goes in `docs/`. `CLAUDE.md` is loaded on every turn of every session, so keep it under 60 lines: one line and a pointer, never a status snapshot. Rewrite `docs/progress.md` rather than appending to it. Prose in these files is normal English.

## 3. Commit

- Stage the files the change touched, by name. Never `git add -A` or `git add .`.
- The message says why, in plain present-tense prose; the diff already says what. End it with the attribution lines the session's system reminder gives.
- `.claude/hooks/check_secrets.py` refuses a commit holding a credential. If it fires, unstage the file and tell the user. Never work around it.
- Pushing, and creating the GitHub repository, need the user's yes each time until they say otherwise.

## 4. Say what to restart

If the change touches the running app, run `npm run build` first: the Start menu Jarvis runs the built `out/` folder, so closing and reopening without a build runs the old code (seen 24 Nov: fixes committed at 15:35 were not live at 16:15). Check the build holds the change (grep `out/` for a string the change added). Then tell the user exactly what to close and reopen. A change they cannot see looks like one that did not work.

## What not to do

- Do not leave config, constants or modules for something that was not built.
- Do not silently narrow the change. If part of it was blocked, finish the rest and say what was left and why.
