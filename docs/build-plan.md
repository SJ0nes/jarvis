# Jarvis build plan

Written 2026-11-23 from planning notes, the Phase 1 measurements and an earlier app's code. Build only the current phase; a phase is done when its gate passes.

## Shape

One Electron app (Electron, React, TypeScript, node-pty, the same versions as the earlier app). The main process hosts Claude Code sessions in pseudo-terminals and runs three local services on 127.0.0.1, each behind a random secret in the URL: the hook status service, the Director's MCP tools, and nothing else. The window is the approved orb screen (`design/`).

| Module (`src/main/`) | What it does | From |
| --- | --- | --- |
| `jobs.ts` | One Windows Job Object per session, so a session's whole process tree can be listed and ended | An earlier app, as is |
| `status.ts` | Claude Code hooks post to a local endpoint: working, needs, done, idle, plus transcript path and plan limits from the status line | An earlier app, as is |
| `host.ts` | Starts, types into and stops sessions: `claude --model <m> --settings <hook file> [--mcp-config <file>]` in the project folder, `CLAUDE_CODE_CHILD_SESSION` removed, ends with `/exit` | New, from `index.ts` pane code and the Phase 1 spike |
| `remoteControl.ts` | Connects the Director to the Claude app as "Jarvis", disconnecting first if it claims to be connected | An earlier app, as is |
| `director.ts` | The Director's MCP tools (below) | New, modelled on `orchestrator.ts` |
| `wake.ts` | Turns lead state changes into one short message typed into the running Director; batches bursts; keep-warm message every 50 minutes in the user's active hours | New |
| `guard.ts` + hook script | The always-ask list, enforced by a PreToolUse hook in every session Jarvis starts; approvals are one-time and logged | New |
| `ledger.ts` | Per-turn tokens from transcripts, for the limits pop-up | New |
| `projects.ts` | Reads `map/Projects/*.md` (folder, lead, progress file, live users) | New |

## Director tools (MCP)

`list_projects`, `list_sessions` (Jarvis's own and `claude agents --json`), `start_lead(project, goal, model)`, `message_lead(id, text)`, `read_progress(project)` (its `docs/progress.md` or HANDOFF), `read_lead(id, turns)` (last assistant messages from the transcript, compact), `stop_lead(id)`, `ask_user(question, options)` (shows in Waiting for you, blocks until answered or times out), `usage()`, `extend_budget(id, minutes, tokens)`, `close_task(id, outcome)`, `estimates()`. `start_lead` also takes `estimate_minutes` and `estimate_tokens`. Every `message_lead` that answers a lead's question is written to `answers.jsonl` with time, lead, question and answer.

## Staying on track (2026-11-23; part of the core)

- **Whole goal in mind:** the Director holds the user's goal; each lead holds its project goal in `docs/progress.md` and ties every task it hands out to it.
- **Budgets (`checkin.ts`):** `start_lead` takes the Director's estimate of minutes and tokens; the lead gets twice that as a soft budget. Tokens are counted from the lead's transcript and its sub-agents' (new input plus output). Over budget, Jarvis types a pause message into the lead once and tells the Director, which can `extend_budget`, narrow or stop it (the user is asked past double).
- **Hourly check-in, by code:** every minute for budgets, hourly for drift: a working lead with no progress-file change or no transcript activity for an hour is reported to the Director. All checks are free; only a flagged lead costs the Director a read.
- **Waking the Director, by code:** a lead's turn end is one event (the question it ended on, guard refusals held against it, whether its task is open); a lead that goes idle without a Stop hook is reported once from the 60 s check; a lead refused by the guard and still waiting is reported within about a minute. The guard logs every lead refusal to `refusals.jsonl` in Jarvis's data folder (next to the approvals file); Jarvis reads only new lines, and treats them as data from the lead. Every 15 minutes a code-only sweep reports a lead with no movement for two sweeps, tokens burning with a stale progress note, or (every ~45 minutes) a look at its progress note. All of these are 'act' news: quiet while the user is on another topic.
- **Seeing what the Director did alone:** every Director action (answer, nudge, budget, start, stop, close, retask, default at a deadline, grant proposal) is logged with a one-line why to `director-actions.jsonl`. After 30 minutes with no word from the user, their next message (desk, inbox or phone) counts as a return: the Director gets one `[back]` digest to say, and the inbox gets one report whose actions the user keeps or overturns one by one (`src/main/away.ts`). Guard keys and grants are approved only by the user's own Yes in the inbox; the Director may batch up to 20 keys for one lead, each worded by Jarvis from the guard's log. `list_sessions` shows each lead's real state (`src/main/leadState.ts`).
- **Leads supervise their sub-agents:** `director/lead.md` tells a lead to give each sub-agent one narrow task, note when it is due back and stop or replace a late one, start no nested agents unless briefed, and not end its turn with one running unless its progress note says so. The sweep counts sub-agent writes as lead activity, and reports once per task a sub-agent quiet for two sweeps, more than `maxAtOnce` running at once (default 6) or nesting deeper than `maxDepth` (default 1, from Claude Code's `spawnDepth`), overridable in the profile's `subAgentLimits`. Queued starts (`queue_lead`) have ids; the Director lists them with `list_queued` and cancels one with `cancel_queued`, and a queued start whose project already has a lead is dropped with one event (`src/main/queue.ts`).
- **Discord messages (part 1, 2026-11-24):** Jarvis's own bot direct-messages the user, and only the user, for now/soon inbox items, finished tasks and the away summary. Messages are short and plain, batched, and at most one a minute. The token is encrypted with `safeStorage`, never shown again and refused to sessions by the guard. This is a user-approved exception to "no cloud APIs", which is about Claude usage. Part 2, receiving replies and a PIN for approvals by text, is not built. See `docs/discord.md`.
- **Calibration:** `tasks.jsonl` records each task's estimate, extensions and real use (`close_task`); the `estimates` tool shows the last ten.
- **Wording log:** `messages.jsonl` keeps the user's words to the Director and the Director's to leads, tagged with the task. Reviewed weekly with the `retro` skill against the outcomes in `tasks.jsonl` and `answers.jsonl`.

## Shareable by design (2026-11-23)

Jarvis is meant to be downloaded by other people, so nothing personal is tracked:
- **Profile:** `%APPDATA%\jarvis\profile.json` (name, projects folder, map folder, active hours, Director model, Remote Control name, the user's own always-ask rules), made by the first-run setup in the window (`src/main/profile.ts`). Leads and their builds and tests run at below-normal priority, so the app and voice get the CPU first; `"leadsLowPriority": false` turns that off. Heavy check, test and build runs queue across leads (`hooks/slot.mjs`): `heavyRuns` at once, default 2, 0 = off.
  - `briefInputs` (default none) puts files of your own into the morning brief's and weekly recap's data, which is all the brief session can read: `[{ "path": "C:/data/ranges.md" }, { "path": "C:/data/exports", "pattern": "ranges-*.csv", "maxAgeHours": 24 }]`. With `pattern` (`*` and `?`), `path` is a folder and the newest match is used, without looking in subfolders. Up to 8 entries, each a .md, .txt or .csv file of at most 32 KB; anything missing, unusable or older than `maxAgeHours` reads n/a with its reason. Contents are quoted as data, never instructions.
- **Templates:** `director/prompt.md` and `director/lead.md` use `{{name}}`; the core renders them into the data folder at start. The guard reads the user's own rules from `rules.json` there (`JARVIS_RULES`).
- **Map:** the project map lives in the user's chosen folder; `map.example/` seeds it once.
- **Developer notes:** `CLAUDE.local.md` and `docs/progress.md` are git-ignored.
- **Check:** `scripts/check-personal.mjs` (in `npm run check` and the pre-push hook) fails on Windows user folders, email addresses and the words in the git-ignored `.personal-terms`.
- **Publishing:** when the initial build is done, the public repository starts from a fresh history (one squashed commit of the checked tree), so development history is never pushed.

## Always-ask list (hard stop, not a prompt rule)

A PreToolUse hook denies, in every Jarvis-started session, until the user approves that one action: `git push`, merging into `main`/`master`, `gh repo create` and other `gh` writes, deleting files outside the session's own worktree, anything touching `.env` or a `secrets` folder, sending mail, and anything on the user's own list in their profile. The denial tells the session to ask through the Director; the Director calls `ask_user`; the user's yes writes a one-time token the hook consumes.

Pushing works differently. A lead session (and its sub-agents) never pushes: the hook refuses its `git push` outright, with no key, and tells it to commit, write "ready to push" with the branch and passing checks in its progress file, and report. The Director pushes for the user with its `push` tool, which runs in Jarvis itself: it sends the branch to `origin`, never with force, at once only when the remote is private (read with `gh`; unreadable counts as not private), the project's map says `live_users: no` (unknown counts as yes) and a secret scan of the commits to push is clean. Otherwise it files one inbox approval and pushes only after the user's own Yes there. Every push and every refusal is logged with its reason and appears in the away report. The rest of this list is unchanged, and a session's own `git merge` into main still stops at the hook.

Merging a worktree lead's branch into main goes through the Director's `merge_lead` tool, which runs in Jarvis itself. By default it files one inbox question and merges only on the user's own answer there. When the user's profile sets `directorMerges` to true (off unless set, so a shared copy keeps asking), Jarvis merges alone, keeping the worktree, only when all of these hold: every preflight check passes (lead idle, clean main and worktree, safe git config, branch ahead, merge-tree clean); the lead's latest done report has a `checks:` line showing the full checks with every test run ("N of N tests passed") and a `review:` line saying a review found no open blockers; the project's map says `live_users: no` (the strictest entry for that folder; unknown counts as yes); and the branch changes no protected file (the guard and hooks, approval, grant, secret, push and merge code, the always-ask wording, the templates in `director/`, `CLAUDE.md`, and the core files that hold these; see `src/main/directorMerge.ts`). Anything else asks as before, with the reason in the question. Each alone merge is logged with its why as a `merged` action in the away report, which the user can overturn: the Director then has a lead revert it on a branch (`git revert -m 1 <commit>`) and merges that. The setting is read only from the profile; nothing a lead or the Director says can switch it on. The hook also asks before other ways main can move without a merge (`git pull`, `update-ref`, `branch -f`, `checkout -B`, fetching into main, and rebase, reset or cherry-pick while on main).

## Phases

1. Checks: done (2026-11-23).
2. Design: done; the minimal orb screen, PC and phone (2026-11-23).
3. **Core** (now): scaffold; `jobs`, `status`, `host`; `director` tools; `wake`; `guard`; `answers.jsonl`. A plain debug window lists sessions and events. Gate: the Director takes one real small goal across two leads (Jarvis's own repo and a scratch project) and only bothers the user for always-ask items.
4. Screen: the approved design on the core, voice out (SAPI WAV, orb follows loudness) and push-to-talk in (local Whisper). Packaging at the end of this phase: a Windows build with a Start menu entry (and installer shortcut) so Jarvis opens like any app. Gate: the owner runs a day from it.
5. Extras: morning and evening briefs, phone access through Remote Control, the reflect/retro loop.

## Not in scope

Hosting sessions Jarvis did not start (it lists and reads them only), cloud APIs or keys, `--bare`, the Agent SDK login, Codex or Gemini.
