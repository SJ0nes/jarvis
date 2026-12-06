# Voice commands

A few everyday things are answered by Jarvis's own code, with no model and no plan usage. A desk turn (spoken or typed) is checked against a fixed list before any session sees it. If the whole sentence is a listed phrase, the command runs; anything else goes to Jarvis as usual.

## Phrases

| Say | You get |
| --- | --- |
| "what time is it", "what's the time" | the time |
| "inbox count", "how many in my inbox", "how many items are in my inbox", "how many things are in my inbox" | how many items wait in the inbox |
| "which leads are running", "what leads are running", "which leads are working" | each running lead and its state |
| "plan usage", "what's my plan usage", "what is my plan usage", "how much of my plan have I used" | the five hour and weekly limits, and the reading's age if over 10 minutes; "not available" when there is no reading |
| "open", "start" or "launch" and an app's name or alias | opens it |
| "close", "quit" or "exit" and an app's name or alias | asks it to close |

You may begin with "Jarvis" or "hey", "ok" or "okay Jarvis", then "please", "can you" or "could you", and end with "please" or "Jarvis". Case and punctuation do not matter. There is no guessing: "what time is it in Tokyo" is not a command.

Nothing is matched when the turn answers a question Jarvis just asked, while you are talking an inbox item through, when it is addressed to the Director, when it comes from Discord, or when no Jarvis session is running.

## Your apps

Apps come only from `apps` in your profile, `%APPDATA%\jarvis\profile.json`. Close Jarvis, edit the file, then open Jarvis again.

```json
"apps": [
  { "name": "Editor", "aliases": ["notes"], "open": "C:\\Program Files\\Editor\\editor.exe", "process": "editor.exe" },
  { "name": "Downloads", "open": "D:\\Downloads" },
  { "name": "Search", "open": "https://example.com/" }
]
```

- `name`, and optional `aliases`: what you say. A name that two apps share does nothing.
- `open`: a full path to a `.exe` file or a folder that exists, a full path to a `.lnk` shortcut, or an `http` or `https` address. Nothing else: no scripts, network paths, other kinds of address or arguments.
- A shortcut is looked inside each time you ask for it. It opens only if it points at a `.exe` or folder that exists on one of this PC's drives and passes it no arguments; one that cannot be read is not opened.
- `process` (optional): the program's image name, as Task Manager's Details tab shows it. With it, Jarvis says whether the app came up and can close it.

An entry that breaks these rules is skipped, and the log says why. The rest of the profile still loads.

Closing asks the app to close and never forces it, so an app with unsaved work can ask you. Jarvis never closes Windows' own processes, terminals, Claude, Node, Electron or itself.

## Rundowns

An app entry may have a `rundown`: phrases that read the app's own data file and say what is in it. Jarvis does this in code, with no model, and only ever reads the file, afresh each time.

If the app's launcher is a script, `open` may be the app's local web address instead, such as `http://localhost:3000`; that opens only while its server is running.

```json
"apps": [
  {
    "name": "Tracker",
    "open": "http://localhost:3000",
    "rundown": {
      "file": "C:\\apps\\tracker\\data\\data.json",
      "version": { "field": "version", "is": 3 },
      "timeZone": "Europe/London",
      "commands": [
        { "say": ["task rundown"], "count": { "list": "tasks", "by": "status", "noun": "task", "values": { "todo": "to do", "done": "done" } } },
        { "say": ["deadlines this week"], "due": "week" },
        { "say": ["what's overdue"], "due": "overdue" }
      ],
      "due": [
        {
          "list": "tasks",
          "date": "dueOn",
          "name": [{ "field": "projectId", "list": "projects", "show": "title" }, "title"],
          "what": "due",
          "whatField": "nextStep",
          "skip": [{ "field": "status", "in": ["done"] }]
        }
      ]
    }
  }
]
```

| Key | Meaning |
| --- | --- |
| `file` | The data file: a full path on one of this PC's drives, ending `.json`, at most 5 MB. |
| `version` | `field` and `is`: the value the file must hold there, so a changed layout is not misread. |
| `timeZone` | Optional. The zone that decides what "today" is; the PC's own if left out. |
| `commands` | Each has `say`, a list of whole sentences, and exactly one of `count` or `due`. |
| `count` | `list` to count, `by` the property holding each row's status, `noun` (singular; an "s" is added), and `values`: each status in the data and the words said for it, in the order said. Only entries that are objects are counted. |
| `due` (in a command) | `"week"` (today and the next 7 days) or `"overdue"` (before today). |
| `due` (in the rundown) | The sources the due commands read. Needed if there is such a command. |
| `due[].list` | The list to look through. |
| `due[].date` | The property holding the date, as `YYYY-MM-DD`. Other values and impossible dates are skipped. |
| `due[].name` | What names a row, joined with commas. Each part is a property, or `{ "field", "list", "show", "key" }`: find the row of `list` whose `key` (`id` if left out) equals this row's `field`, and say its `show`. |
| `due[].what` | What is due. |
| `due[].whatField` | Optional. A property whose text, when not empty, is said instead of `what`. |
| `due[].skip` | Optional. A row is left out if any condition matches: `{ "field", "in": [...] }` (one of these values), `{ "field", "set": true }` (not null) or `{ "field", "future": true }` (a date after today). |
| `due[].minDays` | Optional. The smallest number of days from today a date may have: `1` leaves out today and earlier, `-7` anything more than 7 days late. |

A `list` is a path of property names with dots, such as `store.tasks`, and so is `version.field`. The other fields are single property names.

You hear, for example, "7 tasks: 3 to do, 2 done, 2 not in your list.", "2 due in the next 7 days: Garden, paint, due, tomorrow; ...", "1 overdue: Garden, paint, due, 3 days late.", "No tasks.", "Nothing is due in the next 7 days." or "Nothing is overdue." At most 5 items are said, then "and N more". Text from the file is stripped of control and invisible characters and cut to about 60 characters.

You hear "Tracker is not available:" and a short reason, never a guess, when the file is missing, cannot be read, is too big or is not JSON; when the version field is absent or different; when a list named is not a list; when a list has rows but none has the `date` or `by` property; or when a source's `date` values (or those a `future` skip looks at) are there but not one is a `YYYY-MM-DD` date.

A rundown that breaks these rules, or has a key not listed here in the rundown, a command, `count`, a source, a join or a skip, is skipped and the log says why; the app still opens and closes. A phrase that another command also has (built in, an app's open or close, or another rundown command) does nothing, and the log says so.

**Rundown replies never go to a model.** They are shown and spoken on this PC and kept in Jarvis's message log, where they are marked so the note a restarted session gets says only that there was a rundown. They are not sent to Discord or the phone.

## Changes: read-back and yes

A spoken change is never made on the first sentence. Jarvis reads back what it would do and ends with "Say yes to do it". Only a clear yes applies it: exactly "yes", "yes please", "yes do it" or "yes go ahead" (one "Jarvis" before or after is fine). Anything else cancels it, including "yeah", "no" or a new question, and that turn is not passed on to a session. Whatever you say next to the desk, even a turn meant for the Director, answers the held change first.

- The window is 15 seconds. With no answer Jarvis says it cancelled and nothing changed. A clear yes within 60 seconds after a cancel or timeout is answered "That was cancelled, so nothing changed." and goes no further; after that it is an ordinary turn.
- "Undo", "undo that" or "undo the last change" reads back how the last change would be reversed and needs a yes too. It works once, within 10 minutes of the change.
- A Discord message while a change is held only cancels it, even a "yes". It is then sent on as usual.
- Undo exists only while a change command is loaded (see "Spoken changes" below). Opening and closing apps stay direct, with no yes.

## Spoken changes

An app that has a local change route can take three fixed changes by voice. Add a `changes` block to its entry in `apps` (profile.json). Jarvis reads the change back and sends it only after a clear yes. All values here are made up:

```json
{ "name": "Desk", "open": "http://127.0.0.1:3000/", "changes": {
  "url": "http://127.0.0.1:3000/api/local/change",
  "header": "x-desk-change",
  "file": "C:\\apps\\desk\\data.json",
  "token": { "header": "x-desk-token", "folder": "C:\\apps\\desk", "file": "private\\change-token" },
  "version": { "field": "version", "is": 4 },
  "stages": { "saved": "saved", "applied": "applied", "online_test": "online test", "interview": "interview",
              "assessment_centre": "assessment centre", "offer": "offer", "rejected": "rejected", "withdrawn": "withdrawn" } } }
```

- `url`: the change route, `http://127.0.0.1:<port>/<path>` and nothing else. Jarvis posts only to this address.
- `header`: the header the route wants, lowercase and starting `x-`. Jarvis sends it set to 1, and no cookies, Origin or Sec-Fetch headers.
- `file`: the app's data file, a full path ending `.json`. Jarvis reads it to find the firm or contact you named, and again just before sending, to see nothing changed since the read-back.
- `token` (if the route wants a key): `header` is the header it goes in (lowercase, starting `x-`, not the same as `header` above); `folder` is the app's folder, a full path; `file` is the key file inside it, written relative to the folder (no `..`). Jarvis reads the key afresh before every change and every undo, sends it only in that header, and never says, shows, logs or stores it. If the file is missing, empty or holds more than one plain word, or the app answers 401, Jarvis says the app's change key isn't available and sends nothing else. Without a `token` block no key is sent.
- `version`: a field in the file and the value it must have. A different value means Jarvis changes nothing.
- `stages`: how each of the eight stages is said aloud, in letters only. No two may sound the same.

The sentences, with the firm named as it is in the file (add the role when a firm has more than one application, and Jarvis lists the roles if you do not):

- "Move <firm> to <stage>."
- "Set the next step for <firm> to <a few words> on <date>." The date is today, tomorrow, a weekday (the next one) or a day and month such as "3 December".
- "Mark the follow-up with <contact> as done." Also "followed up with <contact>".

After the read-back, "yes" does it and "undo" reverses it, with its own read-back and yes. A follow-up marked done can't be undone by voice. A stage undo may not restore the applied date, a cleared close date or the interview round, and says which it missed. Undo is refused if the entry changed since.

**What is never sent:** only an id taken from the file, a stage from the fixed list, a date Jarvis worked out itself, and the next step's words, which must be short and letters and digits only. No other heard word is sent.

When it goes wrong you hear one of: "Desk isn't running, so nothing changed."; "Desk didn't answer and nothing changed." (or "...but the change is saved", or "check the app" when the file does not say; Jarvis never sends it again); "Desk refused that change."

Only the first app with a `changes` block is used; the log names the others it skipped. A bad block is skipped with the reason in the log. Your sentence and the replies hold the app's data, so they are marked and never given to a model.

## Turning it off

Add `"voiceCommands": false` to the profile. Every turn then goes to Jarvis.

## Log

`router-log.jsonl` in the same folder gets one line per desk turn: whether it matched, the command, the app's name, how long it took and the result. The words of a turn that did not match are not stored there.
