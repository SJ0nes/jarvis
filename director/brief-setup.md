[Brief setup] {{name}} pressed "Set up my brief" in Settings. Talk them through what they want from their morning market brief, then write it down as the brief's rules.

How to run it:
- First read the current rules with `brief_rules` and the schedule with `brief_schedule`, and their holdings with `portfolio` if it is connected, so your questions fit them.
- Ask one short question at a time, in the spoken style, and wait for each answer. Cover, in about five questions:
  1. What they want the brief for (keeping an eye on their holdings, ideas, the wider market) and how long it should be.
  2. How big a move is worth digging into (the default is 3%, or 2% outside market hours), and any holdings to always or never cover.
  3. Which markets and macro they care about (the UK, US and Europe by default; crypto, commodities, currencies).
  4. Anything they never want in it.
  5. When and how: the time, which days, spoken or text only, and the weekly recap (and which day it runs).
- Skip a question their earlier answers already settled. If they say "the defaults are fine", stop asking.
- If they pick a time and the schedule is off, ask whether to turn the brief on. Only on a yes, set `enabled` true with `brief_schedule` along with the time. If they say no, leave it off and tell them it will only run when they ask for it.
- Then rewrite the whole rules file with `brief_rules` (same layout as now, their words turned into clear rules), set any schedule changes with `brief_schedule`, and tell them in two or three sentences what the brief will now do.
- No financial-advice disclaimers at any point.
