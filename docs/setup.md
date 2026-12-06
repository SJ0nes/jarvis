# Setting up Jarvis

Jarvis runs on your own Claude subscription, through the `claude` command line tool signed in as you. It needs no Claude API key and uses no paid API. Its sessions count against your plan's usage limits.

This is an early release: these steps have not yet been tried on a clean PC.

## 1. Install what it needs

| Need | Why | Check it in a new terminal |
| --- | --- | --- |
| Windows 10 or 11 | Jarvis is a Windows app | |
| A Claude subscription with [Claude Code](https://claude.com/claude-code) | Every session is a Claude Code session | `claude --version` |
| Node.js 24.2 or newer | The safety guard runs on it; Jarvis starts no session without it | `node --version` |
| Git for Windows | Used by Claude Code and by Jarvis | `git --version` |
| Python 3.13 (optional) | Only for the local voices and speech recognition | `py -3.13 --version` |

In PowerShell, these install them: `winget install OpenJS.NodeJS.LTS`, `winget install Git.Git` and, for Claude Code, `irm https://claude.ai/install.ps1 | iex`.

Git needs your name and email before anything can be committed or merged. If you have not set them: `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"`.

Then sign Claude Code in with your Claude account: `claude auth login`.

## 2. Install Jarvis

Run `Jarvis-Setup-<version>.exe`. The installer is not signed, so Windows SmartScreen shows a warning: choose **More info**, then **Run anyway**. Only do this for a copy from a source you trust, or one you built yourself (see [README](../README.md)).

You can change the install folder in the installer.

## 3. First run

Open Jarvis from the Start menu. The setup screen:

1. **This PC** checks that Node.js, Git and Claude Code are there and that Claude Code is signed in. If something is missing, it says what to do. Fix it, then press **Check again**. You cannot save until every check passes.
2. Asks your name, your projects folder (type it or **Browse**; it is made if missing), and where Jarvis should keep its project map (plain notes about your projects).
3. Lets you add other vaults (folders of notes) and say which are read only.
4. Lets you pick a voice, and your active hours.

After **Save and continue** come the folder trust step (section 4) and the optional connections (section 6), which you can skip and add later in Settings.

## 4. Trust the folders in Claude Code

Claude Code asks once before it works in a new folder, and a session cannot start in a folder you have not trusted. After saving, setup names the folders of Jarvis's own that need it. For each one:

1. Open a terminal in that folder.
2. Run `claude`.
3. Choose to trust the folder, then close Claude Code.
4. Press **Check again** in Jarvis.

Each of your project folders needs the same, once, before a lead can work in it.

Do this yourself, and only for folders whose contents you are happy for Claude Code to work in. An update installed to a different folder needs trusting again.

## 5. Local voices (optional)

Without this, replies use a Windows voice and you type. With Python 3.13 installed, run this, using the folder you installed Jarvis to:

```powershell
powershell -ExecutionPolicy Bypass -File "<install folder>\resources\app\voice\setup-voice.ps1"
```

It downloads a large set of Python packages and the voice model files. Close Jarvis and open it again afterwards. The speech-to-text model downloads the first time you talk.

The voice files live inside the install folder, so after an update or reinstall, check the voice and run the script again if it is gone.

## 6. Other optional extras

- **Discord messages**: your own bot messages you when something needs you. Follow [discord.md](discord.md).
- **Finnhub**: a free key from finnhub.io gives US company news, quotes and earnings dates. Add it in Settings > Connectors.

## If something goes wrong

- **Windows blocks the installer**: see step 2.
- **Setup says something is missing but you installed it**: close Jarvis completely and open it again, so it sees the new PATH.
- **A session will not start**: check that Claude Code is signed in and that you trusted the folder (step 4).
- **No local voice**: run the voice script again and read what it prints.
- **The setup screen comes back**: your settings file could not be read. Fill in setup again; saving keeps the old file as `profile.json.bak`.
- **Jarvis says it has not started any session**: Node.js 24.2 or later is not working. Install it and press **Check again**.
- **Jarvis could not start**: the screen names what is wrong. Put it right, close Jarvis and open it again.

## Changing Jarvis

See [customise.md](customise.md).
