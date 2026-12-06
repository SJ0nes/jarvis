// What the screen shows of the weekly learning pass. Built in main (src/main/scorecardWeek.ts), sent over the
// `scorecards:week` IPC channel. Every text field is plain text; a value that cannot be read is an "n/a (CODE): why" line.

export type ProposalMark = 'new' | 'repeat' | 'worth building'

export interface WeekProposalView {
  /** Stable key from code, e.g. `waste:bad estimate`, `estimate:<project>`, `down:fix`. */
  key: string
  /** The proposed change, one line. A proposal only: nothing is changed by it. */
  change: string
  /** Why it keeps happening, one line, or an n/a line. */
  cause: string
  mark: ProposalMark
  /** Distinct earlier weeks (within the last 8) that had the same key. */
  earlierWeeks: number
}

export interface WeekView {
  /** Monday of the week, local, YYYY-MM-DD. */
  weekStart: string
  /** One line of counts, e.g. "12 tasks: 7 right, 2 partly, 1 wrong, 2 not judged; thumbs 5 up, 1 down". */
  headline: string
  /** Up to 4 summary lines from the weekly synthesis; empty when summaryNa is set. */
  summary: string[]
  summaryNa: string | null
  proposals: WeekProposalView[]
  /** True when the note file exists in the map, so "Open the full note" can work. */
  canOpen: boolean
}

/** The `scorecards:week` reply: the latest weekly note, or null with a line saying why (e.g. when the first is due). */
export interface WeekReply {
  view: WeekView | null
  note: string
}
