# Discord messages

Jarvis can send the user a direct message on Discord, through a bot the user makes and owns, when something needs them: an inbox question or approval of urgency now or soon (with its inbox id and options), a report waiting for sign-off, a task that finishes, and the summary of the away report. It also pings once when work has stalled: nothing has worked for five minutes while a task is open or a queued one is due. The user can message the bot back: to talk to Jarvis, and to list, open and decide inbox items. Approvals by message need a PIN.

## Why this is allowed
CLAUDE.md says no paid or cloud APIs. That rule is about how Jarvis uses Claude: every Claude turn still goes through the real `claude` CLI on the user's own subscription. Discord is a deliberate, user-approved exception for Jarvis's own notifications to the user. It is free, it is off until the user sets it up, and it never touches Claude.

## How it works
- `src/main/discord.ts`: the Notifier batches and rate-limits messages, so a burst of items becomes one message and there is at most one message a minute. It retries quietly when Discord can't be reached, and it never throws into the rest of Jarvis. It sends over Discord's plain HTTPS API (`/users/@me`, `/users/@me/channels`, `/channels/{id}/messages`) from the main process: outbound only, with no open port and no package.
- **What is sent:** questions from the Director's `ask_user` and from spoken questions, approval requests and grant proposals. A finished task is sent only when it closes as done; a stopped or retasked task is not. A report filed for sign-off (a lead's turn, or the Director's `file_report`) is sent as its project and inbox id only. Questions and reports marked whenever are not sent. A stall ping carries only the names of the leads with open tasks, the number of queued tasks that are due and the minutes quiet, and it is not repeated until a lead or background work has run again.
- **What a message may contain:** short plain text only. Code is left out, and anything that looks like a key or token is hidden, because the text passes through Discord's servers. A message Jarvis sends about an approval never shows its action: it only says one is waiting, with its inbox id. The action shows only when the user asks with `open`, cleaned the same way. The away summary gives counts only.
- **Who it messages:** only the allowed user ID in the profile (`discord.userId`), which the user enters in Settings. Mentions are turned off on every message.
- **When it sends:** the switch (`discord.enabled`) is off by default. Nothing is sent until a token is set, a user ID is set and the switch is on. The "Send test message" button needs the token and the user ID, but ignores the switch.

## The bot token
- **Who enters it:** the user, in Settings > Discord. It goes straight to the main process, which encrypts it with Electron `safeStorage` (Windows DPAPI) into a file in Jarvis's data folder (`src/main/discordToken.ts`).
- **What the window sees:** only whether a token is set, with Replace and Remove.
- **When it is read:** decrypted only at the moment a request is made, and placed only in the `Authorization` header.
- **Where it never goes:** a tracked file, a log, the Director, a lead, a prompt, an environment variable or a transcript.
- **Errors:** they carry a short code and a fixed sentence, never the token, the URL or Discord's reply.
- **The guard:** it refuses any session that reads, writes, copies or names the token file, as it does for the grants file. No approval key unlocks this.
- **Limit:** the encryption is tied to the Windows user account, so it protects the token from other accounts and from copying, not from code running as the same user. The guard rule is what keeps sessions away from the file.

### What the guard catches, and what it misses
The guard refuses:
- the file's name joined by a hyphen or underscore and followed by a dot or a glob, even when split by quotes, carets or backslashes;
- its 8.3 short name;
- any glob directly under Jarvis's data folder.

A code identifier or environment variable of the same words stays usable, so leads can still work on bot projects.

Like the grants-file rule, it matches the command text, so a determined session running as the same Windows user can get round it.

What keeps the token safe in practice:
- it never enters a session's environment, prompt or transcript;
- the guard refuses the plain ways of reaching the file, and no approval can lift that refusal.

## Turning it on
1. Make a bot in the Discord developer portal, put it in a server you share with it, and copy its token.
2. In Jarvis go to Settings > Discord. Paste the token and save it. Enter your own Discord user ID (Developer Mode > right-click yourself > Copy User ID) and save that too.
3. Press "Send test message", then switch on "Send me Discord messages".

## Timed alerts
When the user asks to be reminded at a time, the Director or front voice sets an alert (`set_alert`). At that local time Jarvis itself, with no session needed, sends the line "Alert: <text>" as a Discord direct message and also says and shows it on the desk. Alerts are saved in `alerts.json` in Jarvis's data folder, so a restart loses none. One that came due while Jarvis was off is sent marked "late" if it is under 15 minutes past its time; older ones are dropped and logged. A send that fails is said on the desk, filed in the inbox, and kept as failed.

## Messaging Jarvis back
- **The connection:** `src/main/discordGateway.ts` opens Discord's Gateway, an outbound websocket from the main process, using Node's built-in WebSocket. No port is opened. It asks only for the direct-messages intent, which is not a privileged intent. It runs only while the switch is on, a token is saved and a user ID is set. It keeps the connection with heartbeats and resumes after a drop. It backs off quietly: 1 s, 5 s, 30 s, 2 min, then every 10 min. It stops for good when Discord refuses the token. A message delivered twice on a resume is acted on once.
- **Who is listened to:** only direct messages, not server messages, from the allowed user ID, read from the profile each time, and never from a bot. Everything else is dropped without a reply or a log line (`isAllowedDm` in `src/main/discordInbound.ts`).
- **Talking to Jarvis:** any message that isn't a command goes to the Director like a typed message, marked `[from <name> on Discord]`. The Director's reply comes back as a direct message, cleaned like every other message. It is shown in the window but not spoken. At most 6 messages a minute are passed on, and a message may be 1,500 characters at most.
- **Replies about leads:** the Director's reply to a lead event is also sent when the user last wrote by Discord, or asked to be told when that lead's task is done. It is held back while the guard holds the lead, for a permission prompt, an approval waiting for that lead or any approval just filed, a reply holding something shaped like an approval key, and any batch that holds something other than lead news (the away report, an inbox decision, a panel action). Once the Director answers a lead the guard holds with a message, replies about that lead stay held back for the rest of that task.
- **Which reply goes back:** a reply is read from the session's transcript when its turn ends. Each read sends every finished turn not yet sent, oldest first, and waits until the turn that just ended is written, so each DM answers its own message (`src/main/replyReader.ts`). Limit: if a turn's end never reaches Jarvis at all, its reply goes out at the next turn's end, just before that turn's own reply.
- **Replies to the user's messages** don't wait for the one-a-minute batch. They go out at once, at most 10 a minute, through the same cleaner and the same switch.
- **Commands** (message the bot `help`):
  - `inbox` or `list`: what is waiting, most urgent first.
  - `open q12` or just `q12`: the item. For an approval this shows its request text, with code and keys hidden.
  - `yes q12`, `no q12 why`, `answer q12 words`, `ok q12`. `answer` works on questions and defaults Jarvis applied, not on reports (say yes or no). `ok` acknowledges a default or approves a report, not a plain question.
  - `todo <project> <text>`: adds an item to that project's to-do list, marked as needing you. The longest project name that starts the words is the project. Long numbers are left out of the text.
- **Approvals and browser grants** need the PIN:
  - `yes q12` makes the bot ask for your PIN. Send the digits alone within 2 minutes.
  - Saying no needs no PIN.
  - `answer q12 yes` on an approval is refused.
  - Core checks the PIN again (`decideFromDiscord`), so a Discord message without the right PIN can never approve anything. The Director still can't approve guarded actions either.
- **Messages sent while Jarvis is closed** are not picked up later. Discord does not replay them to a bot that was offline.

## Resuming a plan hold from the phone
A plan hold stops Jarvis starting work until you resume it. No model can lift it. `pause` and `stop` need no PIN. From the phone, resume through Discord:
- **Discord:** send `resume` (or `resume everything`). Nothing is resumed yet: the bot asks for your PIN. Send the digits alone within 2 minutes, or `cancel`. With no PIN set, or with PIN checks off or locked after wrong tries, nothing is resumed: set the PIN in Settings > Discord, wait out the lock, or resume at the desk.
- **Claude Code Remote Control: switched off.** Typing `resume` there does not lift a hold. The check is built (`src/main/phoneResume.ts`, option `remoteResume` of the core) but reads the session transcript, which a lead with a shell could add a fake line to. It has not been tested from a real phone.

## The PIN
- **Where it is set:** in Settings > Discord, 6 to 12 digits.
- **How it is kept:** Jarvis stores only a salted scrypt hash, together with the wrong-try counters. The file is encrypted with `safeStorage` in the data folder, like the token (`src/main/discordPin.ts`).
- **Where it never goes:** it is never sent back to the window, a session, a log or the Director. The guard refuses sessions that name its file, as it does for the token file.
- **Wrong tries:**
  - 5 wrong in a row lock PIN approvals for 15 minutes.
  - 10 wrong since the last right one switch them off until the PIN is set again in Settings.
  - The counters survive a restart. If they can't be saved, the attempt counts as locked.
- **Keeping it out of messages:**
  - A message of digits alone is never passed to the Director.
  - Numbers of 6 or more digits are left out of anything passed to Jarvis, even when split by spaces, dashes, dots, commas, slashes or underscores. Dates such as 2026-11-25 and amounts such as 12,500.00 are left out too.
- **Limit:** the PIN stays in your DM history on Discord. A bot can't delete your messages in a DM. The PIN guards against someone who gets into your Discord account, so use one that isn't used anywhere else.

## Testing it live (the user's own test)
1. Close Jarvis fully, from the tray too, and open it again from the Start menu. `out/` is already built.
2. In Settings > Discord, check that the token and user ID are still set. Set a PIN. Switch on "Send me Discord messages", and the line under it should read "Replies: listening".
3. Message the bot `help`, then `inbox`. Then send a normal sentence: Jarvis's answer should arrive as a DM, and also show in the window without being spoken.
4. When an approval is waiting, send `yes q<id>`, then your PIN. Try a wrong PIN once to see the refusal.
5. From another account, or in a server channel, message the bot: nothing should happen.
