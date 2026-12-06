# Making Jarvis your own

Jarvis is made of plain files, and your own Claude Code can change them with you.

## What lives where

| To change | Where | What it takes |
| --- | --- | --- |
| How the Director behaves | `director/prompt.md` | Close Jarvis and open it again |
| The quick front voice | `director/front.md` | Close and reopen |
| How replies sound | `director/responses.md` | Close and reopen |
| How leads work | `director/lead.md`, `director/shell-rules.md` | Close and reopen, then start a new lead |
| The morning brief and weekly recap | `director/brief.md`, `director/weekly.md` | Close and reopen (to be safe) |
| Skills and agents given to leads | `director/plugin/` | Start a new lead |
| The starter map for a new user | `map.example/` | Used only when a new map is made |
| Your own project map | The map folder you chose (Settings > Projects and vaults shows it) | Nothing: edit the notes at any time |
| Your own always-ask rules | `rules` in `%APPDATA%\jarvis\profile.json` | Close Jarvis, edit, open it again |
| The built-in guard | `hooks/guard.mjs` | Applies to the next action a session takes |
| Instructions for Claude Code working on Jarvis itself | `CLAUDE.md`, `.claude/agents/`, `.claude/skills/`, `.claude/settings.json` | Start a new Claude Code session |
| The app: screen and core | `src/` | Rebuild |

The prompts are templates: `{{name}}` and `{{projectsRoot}}` are filled from your profile. The finished copies in `%APPDATA%\jarvis\prompts` are rewritten at every start, so edit the templates, not the copies. Settings > Jarvis > Restart Jarvis restarts the sessions only; to reload templates, close the app itself.

Personal details belong in your profile or your map, not in the source files.

## Your own rules

Each rule has a `reason` (shown to you), a `pattern` (a JavaScript regular expression, matched without regard to case) and a `kind` (`command` for shell commands, `path` for files that are read or written):

```json
"rules": [
  { "reason": "the live database", "pattern": "prod-db", "kind": "command" }
]
```

An invalid pattern makes the whole profile invalid, and Jarvis shows the setup screen, so copy the file before editing it.

## Installed copy or source checkout?

In an installed copy, `director/`, `hooks/` and `map.example/` are plain files under `resources\app` in the install folder, but **an update replaces them**. For changes you want to keep, work from a source checkout.

Your profile and map are outside the app and survive updates.

## Working from a source checkout

You need the tools in [setup.md](setup.md). Use a Git checkout, since the checks read the list of tracked files from Git. The project's own Claude Code hooks also need Python 3.10 or newer.

```powershell
npm ci
npm run dev
```

`npm run dev` runs the app from source. `npm run build` followed by `npm start` runs a built copy. `npm run dist` makes a new installer in `dist\`. (These have not been tested on a fresh PC.)

A copy run from source uses the same `%APPDATA%\jarvis` data as the installed one, and only one Jarvis runs at a time, so close the other first. Trust the checkout folder in Claude Code once, as in setup. The local voice is set up per app folder: run `voice\setup-voice.ps1` in the checkout too.

## Asking Claude Code to change things

Open a terminal in the checkout, run `claude`, and say what you want, for example:

- "Make the Director's replies shorter. Look at `director/responses.md`."
- "Add an always-ask rule for any command that touches my production server."
- "Add a skill that leads can use to write release notes."
- "Add a setting to the screen for ..."

Claude Code reads `CLAUDE.md` for the project's rules. Ask it to show you the change before you accept it, especially anything in `hooks/guard.mjs`: that file is what stands between a session and an irreversible action.

Do this from your own terminal, not from a lead inside the Jarvis you are rebuilding, because closing Jarvis ends its sessions.

## Check your change

```powershell
npm run check
```

This runs the type check, the linter, the tests and `scripts/check-personal.mjs`, which fails if a tracked file holds a Windows user folder or an email address. To have it also catch your name or project names, list them one per line in a `.personal-terms` file in the checkout (Git ignores it).

Then rebuild: `npm run dist` and run the new installer, and set up the local voice again if you use it.
