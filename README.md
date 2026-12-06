# Jarvis

A voice-first Windows app for working with Claude Code. One **Director** session oversees a **lead** Claude Code session for each of your projects. You talk to (or type to) an orb screen; the Director hands work to the leads, watches them, and puts anything that needs you in an inbox.

## Early release

This is an early release (version 0.1.0). Expect rough edges and changes without notice. Installing and running it on a clean PC is **untested**: steps marked "untested" below have not been tried there.

## Screenshots

These are placeholder images, not real screenshots.

![Placeholder: the orb screen](docs/screenshots/orb.svg)
![Placeholder: project leads at work](docs/screenshots/sessions.svg)
![Placeholder: the inbox](docs/screenshots/inbox.svg)
![Placeholder: first-run setup](docs/screenshots/setup.svg)

## It runs on your own Claude subscription

Jarvis runs everything through the real `claude` command line tool, signed in as you, on your own Claude subscription. It needs no Claude API key and uses no paid API. Every session counts against your plan's usage limits, including the ones Jarvis starts by itself (such as the weekday morning brief, which you can turn off in Settings > Connectors).

## What you need

- Windows 10 or 11
- A Claude subscription, with [Claude Code](https://claude.com/claude-code) installed and logged in
- Node.js 24 or newer (at least 24.2)
- Git for Windows, with your name and email set (`git config --global user.name` and `user.email`), or commits and merges fail
- Python 3.13, only if you want the local voices and speech recognition

## From clone to first lead

[docs/setup.md](docs/setup.md) covers installing each prerequisite, and the install and first-run setup steps, in more detail.

### 1. Build the installer

Clone this repository, then in its folder:

```powershell
npm ci
npm run dist
```

The installer lands in `dist\` as `Jarvis-Setup-<version>.exe`. Both commands download packages and Electron from the internet. To check your copy first, run `npm run check` (type check, lint and tests); tests that need the local voices are skipped until you set those up.

These commands have been run on a fresh export of the source, but not yet on a clean PC. `npm ci` currently reports known vulnerabilities from `npm audit` in some dependencies.

### 2. Install (untested on a clean PC)

Run the installer. It is not signed, so Windows SmartScreen shows a warning: choose **More info**, then **Run anyway**. Only do this for a copy you got from a source you trust, or built yourself.

### 3. First-run setup (untested on a clean PC)

Open Jarvis from the Start menu. It checks that Node.js, Git and Claude Code are there and signed in, asks for your name, your projects folder, where to keep its project map (notes about your projects), any other note folders, a voice and your active hours, then has you trust its own folders in Claude Code, and offers optional connections you can skip.

### 4. Your first lead (untested on a clean PC)

1. In a terminal in one of your project folders, run `claude`, choose to trust the folder, and close it.
2. In Jarvis, tell the Director the project's name (it looks for the folder under your projects folder; otherwise give the path) and what you want done, for example "Add the project demo-app and start a lead to fix its failing test".
3. Watch the lead on the sessions screen. Anything that needs you appears in the inbox.

## Optional

Nothing here is needed to start a lead.

- **Local voices and speech recognition** (needs Python 3.13; untested on a clean PC): set up with `voice\setup-voice.ps1`, as described in [docs/setup.md](docs/setup.md). Without it, replies use a Windows voice and you type.
- **Discord messages** (untested on a clean PC): your own bot messages you when something needs you. See [docs/discord.md](docs/discord.md).
- **Finnhub key** (untested on a clean PC): a free key for US company news, quotes and earnings dates. Add it in Settings > Connectors.

Both are stored only in Jarvis's app-data folder on your PC (`%APPDATA%\jarvis`), never in this repository, and each is sent only to its own service. The Discord token is encrypted with your Windows account. The Finnhub key is a plain file (`connectors.json`) that any program running as you can read, Jarvis's own sessions included; leave it out if that is not acceptable. Discord messages pass through Discord's servers.

## Safety

Every session Jarvis starts runs a guard hook (`hooks/guard.mjs`). It refuses actions on the always-ask list until you approve that one action: things that are irreversible or spend money, pushing, merging, deleting, sending mail, touching production, and anything involving `.env` files or secrets. Vaults you mark read only are refused outright.

The guard reads the text of what a session is about to do. It is a strong safety net, not a sandbox: do not treat it as protection against hostile code running as your Windows user.

## Make it yours

Prompts, rules, skills and the project map are plain files. [docs/customise.md](docs/customise.md) explains how to change them with your own Claude Code.

## Licence

MIT. See [LICENSE](LICENSE).
