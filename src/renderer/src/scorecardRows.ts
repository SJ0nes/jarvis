// Text and ordering for the Finished list and a lead's thumbs. Pure: no React, no clock of its own.
// A value the backend gives as an "n/a ..." string is shown as it is; nothing is worked out in its place.
import type { Entry } from '../../main/scorecard.ts'
import type { ProposalMark } from '../../shared/weekView.ts'

export interface Row {
  taskId: string
  who: string
  goal: string
  ended: string
  outcome: string
  tokens: string
  minutes: string
  thumb: { up: boolean; words: string } | null
  judged: string | null
}

const DAY = 24 * 60 * 60 * 1000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number): string => String(n).padStart(2, '0')

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

const compact = (n: number): string => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n))
const pair = (label: string, est: number | string, used: number | string, fmt: (n: number) => string): string =>
  `${label}: estimated ${typeof est === 'string' ? est : fmt(est)}, used ${typeof used === 'string' ? used : fmt(used)}`
const whenText = (ms: number): string => {
  const d = new Date(ms)
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function rowOf(e: Entry): Row {
  const c = e.card
  return {
    taskId: c.taskId,
    who: c.project ?? c.lead,
    goal: c.goal,
    ended: whenText(c.endedAt),
    outcome: c.outcome,
    tokens: pair('Tokens', c.estimate.tokens, c.actual.tokens, compact),
    minutes: pair('Minutes', c.estimate.minutes, c.actual.minutes, String),
    thumb: e.thumb ? { up: e.thumb.up, words: e.thumb.words ?? '' } : null,
    judged: e.judged ? `Judged ${e.judged.outcome}: ${e.judged.evidence}` : null,
  }
}

/** The last 7 days of finished tasks, newest first; an n/a line from the backend passes through. */
export function finishedRows(entries: Entry[] | string, now: number): Row[] | string {
  if (typeof entries === 'string') return entries
  return entries
    .filter((e) => e.card.endedAt >= now - 7 * DAY)
    .sort((a, b) => b.card.endedAt - a.card.endedAt)
    .map(rowOf)
}

/** "Week of 23 Nov" from the Monday's YYYY-MM-DD; text that is not a date is shown as given. */
export function weekLabel(weekStart: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(weekStart)
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined
  return m && month ? `Week of ${Number(m[3])} ${month}` : `Week of ${weekStart}`
}

/** The proposal's mark as words, so it never rests on colour alone. */
export function markLabel(mark: ProposalMark, earlierWeeks: number): string {
  if (mark === 'new') return 'New'
  if (mark === 'repeat') return `Repeat · ${earlierWeeks} earlier ${earlierWeeks === 1 ? 'week' : 'weeks'}`
  return `Worth building · seen in ${earlierWeeks + 1} weeks`
}

/** The line under the Finished label: thumbs are the user's alone, and how many rows have one. */
export function thumbsLine(rows: Row[]): string {
  const n = rows.filter((r) => r.thumb !== null).length
  return `Thumbs are yours alone: Jarvis never sets one. ${n} of ${rows.length} have your thumb; the weekly pass reads them.`
}

const key = (v: string): string => v.trim().toLowerCase().replace(/^lead[-:]/, '')

/** The lead's newest finished task, matched by lead name or project; null when there is none. */
export function latestFor(entries: Entry[] | string, lead: { name: string; project: string }): Entry | null {
  if (typeof entries === 'string') return null
  const mine = entries.filter((e) => key(e.card.lead) === key(lead.name) || (e.card.project !== null && key(e.card.project) === key(lead.project)))
  return mine.reduce<Entry | null>((best, e) => (best === null || e.card.endedAt > best.card.endedAt ? e : best), null)
}
