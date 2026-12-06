# Research skill: where it lives

Jarvis answers research and "why did X move" questions by one rule set, the `research` skill in `director/plugin/skills/research/SKILL.md` (seen in sessions as `jarvis:research`). The rules: prices first, dated news from two feeds, a compulsory second pass, source and time and confidence on every claim, what was not checked, and three depths.

## Who uses it
- **Leads** already start with `--plugin-dir director/plugin`, so every lead has the skill in any project. `director/lead.md` points to it.
- **The Director** does not get the plugin folder, because its worker agent can write files and the Director must not. Instead its `research_rules` tool returns the skill's text. It has no claude.ai connectors (it starts with only Jarvis's own MCP servers), so it runs quick and standard research itself with `intraday`, `quote`, `news` and web search, and starts a lead with `connectors` for deep work or anything that needs a connector, such as Alpha Vantage's free calls. No session gets mail tools: the launch settings deny the known mail servers and the guard refuses any other mail-shaped tool. `director/prompt.md` points to it.
- **The front voice** runs with strict MCP (no price feeds), so it hands every research ask to the Director with the depth word the user used, and does not answer from web search itself. `director/front.md` says so.

## Tools the skill uses
The Director cannot write files, so Director tools (in `src/main/researchTools.ts`, registered in `src/main/director.ts`) carry the rules and the extras:
- `research_rules`: the text of the skill file.
- `intraday`: the first place for prices. For one US ticker and one day, from Yahoo Finance's public chart endpoint (free, no key, unofficial, so it may be delayed, revised or missing): the previous close, the open, the day's high and low with their New York times, the close, and 1- or 5-minute bars either side of a named New York time. Each bar is checked before use (finite, positive, high above low, on the asked day) and the dropped ones are counted. Anything unreadable is n/a with a reason. Yahoo keeps 1-minute bars for about 30 days and 5-minute bars for about 60. Code: `src/main/connectors/intraday.ts`.
- `quote`: the second place for prices. Finnhub's free quote (open, high, low, latest, previous close) for the stock, its sector fund and the index, with the user's own Finnhub key. The claude.ai connectors give no free intraday prices (Alpha Vantage's intraday series is premium; its global quote is the last close only).
- `news`: up to 30 dated headlines each from Google News (the last 24 hours only, so an older date needs web search) and, with a US symbol and a Finnhub key in the profile's connectors file, Finnhub, newest first. The whole list matters: in the first live test the cause story was the fourth of about thirty. The key never reaches the session.
- `research_log`: one JSON line per answer in `research-log.jsonl` in Jarvis's data folder: question, depth, the feed that found the cause first, the answer, the confidence.
- `research_gap`: a note in `Research gaps/` in the project map folder (the user's vault when the map lives there) when another tool's answer beat ours.

Leads have none of these; they end their report with "Found first by" and any gap, and the Director logs it.

## Sources
Free only: Yahoo's chart data (prices first), Finnhub with the user's own free key (prices second, and news), Google News, web search, and the Alpha Vantage connector's free calls. The Financial Datasets connector needs paid credit, so the skill does not use it. Paid sources are named in the answer for the user to decide, never used.

## Making it live
Leads, the Director and the front voice read their prompts and the plugin when they start: a Jarvis build and restart picks up the tools; new prompt wording is copied in at the next Jarvis start. Until the skill file is in place, `research_rules` answers "n/a" and leads have no `jarvis:research` skill.
