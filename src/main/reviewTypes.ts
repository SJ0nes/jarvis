// Shared shapes of the deep review: the detectors (reviewDetect.ts) find events in a session's transcript and logs with
// code and no model; the run (deepReview.ts) hands capped digests of them to haiku helpers and one sonnet pass.

/** What a detector found. Each is a known way tokens or time are lost. */
export type FindingKind =
  | 'compaction' // the context was compacted
  | 'restart' // a second session for the same lead or Director in the span
  | 'tool-error' // a tool call came back as an error
  | 'error-loop' // the same tool failed the same way three or more times
  | 'refusal' // the guard refused an action
  | 'repeat-approval' // the same action was refused (asked for) again
  | 'fan-out' // many sub-agents started from one turn, or many in all
  | 'repeat-review' // a reviewer sub-agent ran more than once
  | 'reread' // the same file read three or more times
  | 'stop-hook' // a stop hook blocked the session from ending
  | 'idle' // a long gap with nothing happening
  | 'user-wait' // a long gap waiting on the user's answer
  | 'over-estimate' // a task used far more than its estimate
  | 'cache-rebuild' // after a pause the prompt cache had expired and the whole context was written again
  | 'context-bloat' // calls kept re-reading a very large context instead of clearing or handing off

export interface DigestEvent {
  /** Unique within one run, e.g. "S3-E7": session 3, event 7. Helpers and the synthesis cite events by it. */
  id: string
  kind: FindingKind
  /** Epoch ms. */
  t: number
  /** A short exact excerpt from the transcript or log (quote marks removed), so every claim has evidence. */
  quote: string
  /** One line of what was counted, e.g. "Read src/main/core.ts 5 times". */
  detail: string
  /** Tokens lost to this event when they can be read from the ledger; left out when they cannot. */
  tokens?: number
  /** Minutes lost when they can be read from timestamps; left out when they cannot. */
  minutes?: number
}

export interface SessionDigest {
  /** "S1", "S2" … in the order sessions were ranked (most tokens first). */
  key: string
  /** The ledger's src label: "director", "front voice", "lead:<project>", … */
  src: string
  sids: string[]
  t0: number
  t1: number
  /** Billable tokens of the session's rows in the span (sub-agents included). */
  tokens: number
  events: DigestEvent[]
  /** Why the transcript could not be read in full, as n/a text; null when it was. */
  problem: string | null
}

/** What one haiku helper says about one event it was shown. */
export interface HelperFinding {
  /** The DigestEvent id it explains. */
  event: string
  /** The root cause, in one sentence. */
  cause: string
  /** An exact excerpt from the digest it was given; dropped by code when it does not appear there. */
  quote: string
  /** What would have avoided it, in one sentence. */
  improvement: string
}

/** How the user marked a finding while walking through them with the Director. Every finding starts "open"; nothing is picked for the user. */
export type Mark = 'open' | 'todo' | 'task' | 'skip'

/**
 * One inefficient moment in a real conversation, for the user to walk through with the Director: which session,
 * when, a short quote of what happened, what it cost, why, and what to do instead.
 */
export interface Finding {
  /** The DigestEvent id, e.g. "S3-E7". */
  id: string
  kind: FindingKind
  /** The session's src label ("lead:<project>", "director", "front voice") and its session id. */
  session: string
  sid: string
  /** Epoch ms. */
  t: number
  /** Checked against the digest: an exact excerpt of the conversation or log. */
  quote: string
  /** What was counted, from the detector. */
  what: string
  /** Read from the ledger and timestamps; n/a text when it cannot be read. */
  cost: { tokens: number | string; minutes: number | string }
  /** From a haiku helper; n/a text when no helper looked at it (for example over budget). */
  cause: string
  improvement: string
  mark: Mark
}

/** A finished deep review as stored in `<dataDir>/reviews/deep/<span>.json`; marks are saved back into it. */
export interface DeepRecord {
  /** "2026-12-04" or "2026-12-01..2026-12-04". */
  span: string
  /** Epoch ms when it finished. */
  at: number
  findings: Finding[]
  proposals: Proposal[]
  followUps: FollowUp[]
  /** The estimate stated before the run, the budget it was given, and what it spent (n/a text when unread). */
  estimate: number
  budget: number
  spent: number | string
  /** Plain lines on what was left out and why (sessions over budget, unreadable transcripts, no synthesis). */
  notes: string[]
}

/** The arguments of the Director's one `review` tool. */
export interface ReviewArgs {
  kind: 'daily' | 'week' | 'cards' | 'task' | 'deep'
  /** daily and cards: the day (YYYY-MM-DD); left out = the latest. */
  day?: string
  /** deep: a day or "from..to"; left out = yesterday and today so far. */
  span?: string
  /** cards: one project; task: not used. */
  project?: string
  limit?: number
  /** task: a lead's name (its latest task) or a taskId. */
  task?: string
  /** deep: false or left out = only the plan and the estimated cost; true = start it (needs budget). */
  confirm?: boolean
  /** deep: the most tokens it may spend. */
  budget?: number
  /** deep: a finding to open ("S3-E7" or "next"). */
  finding?: string
  /** deep: how the user marked the finding named in `finding`. task needs `project`. */
  pick?: 'todo' | 'task' | 'skip'
}

/** The deep review as the review tool sees it. Every method returns text for the Director. */
export interface DeepApi {
  plan(span?: string): string
  start(span: string | undefined, budget: number): string
  status(): string
  /** The latest (or named) review's summary: proposals, follow-ups, findings left to walk. */
  text(span?: string): string
  open(finding: string, span?: string): string
  pick(finding: string, as: 'todo' | 'task' | 'skip', project?: string, span?: string): string
}

/** What picking a finding produced. A to-do is added at once (the user asked); a task is a request the Director queues with queue_lead. */
export type PickResult = { kind: 'todo'; added: string } | { kind: 'task'; project: string; goal: string } | { kind: 'skip' } | { kind: 'error'; why: string }

export type Size = 'S' | 'M' | 'L'

/** One ranked change for the user to approve. Nothing is ever applied by the review itself. */
export interface Proposal {
  /** "DR-" and six characters, stable across runs for the same change, so later reviews can follow it up. */
  id: string
  rank: number
  title: string
  /** What to change, in one or two sentences. */
  change: string
  /** DigestEvent ids that are its evidence; a proposal with none is dropped. */
  cites: string[]
  /** The detector kind it targets, used to re-measure it later. */
  kind: FindingKind
  /** Upper bound: the tokens and minutes of the cited events that could be read; n/a text when none could. */
  saving: { tokens: number | string; minutes: number | string }
  /** A model's judgement of the size to build, labelled as such. */
  size: Size | string
}

/** A proposal from an earlier run, checked again. */
export interface FollowUp {
  id: string
  title: string
  /** Whether a commit names the id: "built", "not built", or n/a text. */
  built: string
  /** The kind's count per day then and now, and which way it moved; n/a text when it cannot be read. */
  before: number | string
  after: number | string
  moved: 'down' | 'up' | 'same' | string
}
