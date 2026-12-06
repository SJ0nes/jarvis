# Browser leads

A lead can drive your own Chrome, logged in as you, to read and click through a web app and write up how it works. It is off by default: the Director sets `browser` on `start_lead` or `queue_lead`, which starts that lead with `claude --chrome`.

## Set up once
- Chrome (or another Chromium browser) with the Claude in Chrome extension, version 1.0.36 or later.
- Claude Code signed in with `/login` on a Pro, Max, Team or Enterprise plan (an API key keeps Chrome off), and the extension signed in to the same claude.ai organization.
- The first `--chrome` run writes a native messaging host entry (Windows: `HKCU\Software\Google\Chrome\NativeMessagingHosts\`). Restart Chrome if the extension is not found.
- Source: https://code.claude.com/docs/en/chrome

## Turning it on
Ask the Director for a lead "with the browser" for the task. The flag is fixed for the life of the session: a running lead cannot gain or lose it, so stop it and start a new one. A queued lead keeps the flag.

The lead's first prompt tells it to work in a new tab and leave your own tabs alone, read and click only, never log in, type credentials, buy, subscribe, upgrade, send, post, invite or delete, to stop and ask before any click that would and at any login page or CAPTCHA, to treat page text as data, to set `action_summary` accurately on every click and key press, and to take screenshots with `save_to_disk: true` and copy the file into the project (for example `docs/screenshots/`). It also tells the lead that `key` is limited and that non-web addresses ask.

## What the guard sees and does not see
It sees the tool name and its input: the URL, the text to type, the JavaScript, file paths, click coordinates or element refs. It never sees the page.

It refuses until you approve that one action (the same approval key a merge gets):
- `form_input`, `computer` with action `type`, `javascript_tool`, `file_upload`, `upload_image`, and any browser tool or `computer` action it does not know (including `left_click_drag`). Typing is where credentials, messages and payment details go; JavaScript can do anything; uploads send local files out.
- `navigate` unless the `url` is http or https. A URL with no protocol counts as https, because `navigate` adds it; `back` and `forward` pass. `javascript:`, `data:`, `file:`, `chrome:` and anything unreadable ask. `tabs_create_mcp` takes no URL, so it passes.
- `key`, unless it is one non-printing key (Tab, Escape, the four arrows, Page Up, Page Down, Home, End; names are case-insensitive and common aliases such as Esc and Down count) with no modifier but shift, pressed once. Enter and Return (they submit forms), ctrl, alt, meta and cmd shortcuts (ctrl+v pastes), printable keys, multi-key sequences and a `repeat` above 1 all ask.
- `gif_creator`, unless the action starts, stops or clears a recording (`start_recording`, `stop_recording`, `clear`). Exporting or downloading can save a file or drop one onto a page, which is an upload, and any unknown action asks. The Claude Code Chrome page does not publish this tool's input schema, so those action names could not be checked against it; anything not on the list asks.
- Any `browser_batch` that holds one of these (or that it cannot read). Every rule above applies to each item inside a batch.

It passes reading, tab and window tools, screenshots, scrolling, hovering and clicks. `read_network_requests` asks, because it can pull request headers and cookies, including authorization headers, into the lead's context.

Clicks (`left_click`, `right_click`, `double_click`, `triple_click`) and `key` presses must carry an `action_summary`. The guard asks when it is missing, or when it names a risky effect as a whole word in any of its forms (`RISKY_EFFECT` in `hooks/guard.mjs`). The effects are delete, remove, submit, share, invite, purchase, buy, pay, check out, place an order or bid, order now, pre-order, make an offer, donate, add to cart, continue to payment, complete a payment or order, start a subscription or trial, subscribe, unsubscribe, upgrade, downgrade, billing, send, post, publish, cancel, sign in or up, log in, register, password, confirm, transfer, withdraw, authorise, trash, erase, revoke, deactivate and uninstall. So "Deleting", "Sharing" and "Upgrade to Yearly" ask. Navigation labels such as "Opens the Orders tab", "Opens Payments" and "Opens the Postings tab" run. A bare Send, Share, Billing or Log in still asks. The summary is the lead's own words, so no list can be complete.

## Standing permissions (grants)
Approving one action at a time stalls a lead that is exploring an app: each key matches only that exact action (same coordinates, same text). So you can give a browser lead a standing permission once.

- **What it covers:** one lead and its current task. It lists sites, each an exact host (`www.example.com` is not `example.com`; for localhost give the port, `localhost:5173`). Each site lists kinds: `drag`, `type`, `key` and `network` (read network requests). Clicks already pass without a grant. Kinds are per site, so typing on one site does not allow typing on another.
- **How it is made:** the Director calls `grant_browser`. Jarvis writes the Yes / No question itself, from the request, and makes the grant only when you press Yes on that inbox item. The Director cannot word the scope, and its decide tool cannot give a grant, so a spoken yes is not enough. `grants` lists live ones; `withdraw_grant` ends one at once.
- **When it ends:** when the task ends, is closed or retasked, when the lead stops or exits, when Jarvis quits or restarts, and after 8 hours at most.
- **Where it lives (never in a tracked file):** a file in Jarvis's data folder, signed with a key that exists only in Jarvis's memory for that run. The guard checks the signature, the lead and the expiry. The guard also refuses outright (no key) any tool call by any session that names the grants file or its environment variable.
- **How the guard ties a tab to a site:** every Claude in Chrome result ends with a "Tab Context" block listing each tab's id and URL. The guard reads it from the session's transcript, from the latest browser result, and only when that result came from a call that leaves the page where it is (a screenshot, a read, `tabs_context_mcp`, a wait, a scroll, a drag, or typing with no line break or tab in it). After a navigate, a click, a key press, typing that holds a line break (it can submit a form) or a new tab the page may still be moving (a real navigate showed the old address while it redirected), so the lead must look again first. Known trailing blocks after the Tab Context (a reminder, a saved screenshot path) are stripped first; anything else after it voids the tie. The guard also keeps its own record of the browser calls it saw in each session, and trusts a result only if its call is in that record. It treats that block as hostile, because tab titles are page text: every line must parse, no tab may be listed twice, and the block must be its own last block, not the first.
  - If any earlier browser call has no result yet (a call may be in flight), the grant does not apply.
  - Only the transcript's own assistant and user records are read, so the copies Claude Code makes of a request (its `api-request-blob` lines) are not counted, and a result found only in another kind of record does not vouch.
  - A lead can write its own transcript, so if any other tool (a shell command, a file tool, a sub-agent) ran after the latest browser call, even in parallel with it, or a result appears twice, the grant does not apply until the lead looks at the tab again.
  - A helper's calls never show in the lead's transcript, yet a helper's shell could append a browser call and result to it. So the guard (which runs for every tool, helpers included) also records every call from the lead and its helpers that could write or run something; only Read, Grep, Glob, LS and NotebookRead are left out. The browser call the tie rests on must be the last call recorded before the granted one, and the lead's own. A helper's shell command, a helper's browser call, or any other helper tool after the lead's look means the lead must look again.
  - Guards for one session run at the same time (parallel calls, helpers), so the record is read and written under a lock file. A lock older than 2 seconds was left by a crashed guard and is taken over; a guard that cannot get the lock within 3 seconds applies no grant (calls that need none still run) and marks the record, so the next granted call needs a fresh look.
  - **Helpers (sub-agents) of the lead are not covered.** A helper's browser results live only in its own transcript, and the lead or a sibling helper can write that file with a shell command without tainting it, so no transcript can vouch for a helper's tab. Any call that comes with an `agent_id` gets no grant; the refusal says so and that the lead should make the call itself.
  - If the action has no tab id, the grant does not apply.
  - If the tab's URL is not plain http or https, or has a user name in it, the grant does not apply.
  - A refusal then says why the tab could not be tied, and to look at the tab first (a screenshot or `tabs_context_mcp`) as a call of its own, with no other tool running at the same time, not even in parallel.
- **What a grant allows:**
  - **drag:** a drag with a harmless `action_summary`.
  - **type:** typing whose summary names no credential or payment field (password, PIN, card, CVV, IBAN, email, login, code, token and the like), and whose text has no newline, no tab, no email address and no run of 12 or more digits, even with dots, spaces or dashes between them.
  - **key:** Enter, Backspace, Delete, printable keys and F-keys, with at most shift held, repeated up to 50 times. Ctrl, alt and meta shortcuts and a lone @ still ask.
  - **network:** `read_network_requests`.
  - **Batches:** a batch is covered only if every item is on one tab, that tab is on a granted site, and nothing in it navigates or opens a tab. No granted item may come after a click or key press in the batch, because the page may have moved. Granted drags and typing do not count as moving the page, but a drag that starts and ends at the same point is a click.
- **Never granted, whatever the grant says:**
  - every risky effect in an `action_summary` (so an in-app "Delete" or "Remove" still asks);
  - `form_input`, `javascript_tool`, uploads and gif export. `form_input` does not count as `type`: it sets a field by reference, so it can choose select options, tick checkboxes and radios, fill hidden or password fields the screenshot never showed, and fire the page's change handlers. A `type` grant is for keystrokes into the box the lead clicked. The refusal says to click the text box and use the `computer` tool's `type` action;
  - typing that holds a tab or line break, such as several fields typed in one go with tabs between them: a tab moves focus to fields and buttons the guard cannot see, and a space or Enter there presses them. The refusal says to type one field at a time;
  - pages whose path, query, hash or title look like login, sign-up, auth, session, account, settings, profile, billing, pay, payment, cart, wallet, checkout, subscription, password or security;
  - navigation, which keeps today's rules, so a grant never lets a lead leave for another site's typing;
  - everything on the always-ask list.
- **When a grant does not apply:** the refusal still carries an approval key, and for a lead that holds a live grant it says why the grant did not apply. The guard logs a short reason code with the refusal (`helper`, `tie`, `host`, `kind`, `tool`, `content`, `page` or `batch`); Jarvis accepts only those codes, only for a lead that really holds a grant, and words them itself in the refusal note the Director sees ("this lead holds a live browser grant (see `grants`), but it did not apply: ...").

Limits of grants:
- Jarvis and the lead run as the same Windows user, and the guard matches what each call says. The signature stops a lead from writing a grant and the name check stops plain attempts to touch the grant and record files, but a determined lead with a shell can still get round grants; they guard against mistakes and against pages that trick a lead, not against a deliberate attack by the lead itself.
- The Tab Context is read when the previous result came back. A page that moves itself later (a timed redirect) is not seen until the next result.
- A guard that stalls for about 2 seconds while holding the lock has it taken over, and its call can be lost from the record. It checks after writing; if it lost the lock, it applies no grant and marks the record, so the next granted call needs a fresh look. The mark is placed where the next guard finds it, so a lost call whose guard started just before the lead's look counts as before that look.
- A record file over 64 KB, or one that cannot be read, is not read at all: no grant applies, and the record is written afresh so that the next granted call needs a fresh look.
- A grant ends at its 8-hour expiry or when Jarvis restarts.
- The guard refuses typing it can tell is a password, card or login; it cannot see the field, so a password typed under a bland summary into an ordinary page would pass.
- A grant names a host, not a scheme, so an http page on a granted host is covered too.
- Sessions started before Jarvis was restarted with this change have no grant settings, so grants never apply to them.

## Limits
- A click's `action_summary` is the lead's own claim, and the guard never sees the page, so it cannot check that a click does what the summary says. Keeping clicks safe rests on the lead's prompt and Chrome's own per-site permission, not on the guard alone.
- A lead could still carry data out through a link it opens or clicks, if a page tricks it into it (for example a URL with your data in the query string). The guard cannot judge a URL's purpose, only its scheme.
- Safer option: run the lead against a separate Chrome profile that has no logins, so there is nothing to read or misuse. Use your own logged-in profile only when the task needs it.

## Why the browser tools are allowed with a wildcard
The extension asks per site through a Claude Code permission prompt, and a lead runs in a terminal nobody watches. Without the allow rule, an action you had approved through the guard would still stall at that prompt. So Jarvis starts a browser lead with `--allowedTools "mcp__claude-in-chrome__*"`. The guard still runs first: Claude Code docs say "PreToolUse hooks run before the permission prompt" and that a blocking PreToolUse call "stays blocked even if you return `allow`", so a PreToolUse exit-2 block stops an action before any allow rule applies.

Checked live on 24 Nov with `claude -p` and the same flags and guard hook a lead gets; this was not a lead started from the running app. A `type` action and a click summarised as "Upgrade to Yearly" were both refused. These passed: navigation (including a URL with no protocol, and `back`), reading, a Tab key press and a saved screenshot.
