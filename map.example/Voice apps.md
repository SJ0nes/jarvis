---
type: guide
---

# Voice apps

Say "open", "start" or "launch" and a name to open an app, or "close", "quit" or "exit" to ask it to close. Jarvis does this itself, with no model.

This note is only a guide: Jarvis reads the apps from `apps` in `%APPDATA%\jarvis\profile.json`, not from here. Close Jarvis, edit that file, then open Jarvis again.

```json
"apps": [
  { "name": "Editor", "aliases": ["notes"], "open": "C:\\Program Files\\Editor\\editor.exe", "process": "editor.exe" }
]
```

`open` is a full path to a `.exe` file, to a folder, or to a `.lnk` shortcut that points at one of those with no arguments, or an `http` or `https` address. `process` is optional and needed to close the app. `"voiceCommands": false` turns every voice command off.

## Rundowns

An entry may also have a `rundown`, so saying "deadlines this week" reads the app's own data file and answers, with no model. The file is only read, and the reply never goes to a model. Every key is described in `docs/voice-commands.md` in the Jarvis folder.

```json
"apps": [
  {
    "name": "Tracker",
    "open": "http://localhost:3000",
    "rundown": {
      "file": "C:\\apps\\tracker\\data\\data.json",
      "version": { "field": "version", "is": 1 },
      "commands": [
        { "say": ["task rundown"], "count": { "list": "tasks", "by": "status", "noun": "task", "values": { "todo": "to do", "done": "done" } } },
        { "say": ["deadlines this week"], "due": "week" },
        { "say": ["what's overdue"], "due": "overdue" }
      ],
      "due": [{ "list": "tasks", "date": "dueOn", "name": ["title"], "what": "due", "skip": [{ "field": "status", "in": ["done"] }] }]
    }
  }
]
```

If the app's launcher is a script, `open` may be its local web address, as here; that opens only while its server is running.
