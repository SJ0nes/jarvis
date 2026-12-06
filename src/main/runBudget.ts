// Why an unattended run allows no new start just now: the user's daily token budget or the plan reserve line. Pure.
import { STALE_MS } from './fit.ts'
import type { Row } from './ledger.ts'
import { reserveText, type Lines } from './planGuard.ts'
import { weekPace } from './weekPace.ts'

export interface RunBudgetInput {
  /** The open run (runProgress.openRun): null when none; a string when its files cannot be used. */
  open: { since: number; dailyTokens?: number; weeklyPace?: boolean } | null | string
  rows: Pick<Row, 't' | 'i' | 'cw' | 'o'>[]
  five: { usedPct: number; resetsAt: number | null } | null
  week: { usedPct: number; resetsAt: number | null } | null
  /** When the two readings were taken. */
  readingAt: number | null
  lines: Lines
  now: number
}

const when = (t: number): string => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** Null when a start is allowed. Unreadable run files block (fail closed). */
export function runBudgetBlock({ open, rows, five, week, readingAt, lines, now }: RunBudgetInput): string | null {
  if (open === null) return null
  if (typeof open === 'string') return `the run cannot be checked: ${open}`
  const why: string[] = []
  if (open.dailyTokens !== undefined) {
    const day = new Date(now)
    day.setHours(0, 0, 0, 0)
    const from = Math.max(day.getTime(), open.since)
    const used = rows.reduce((n, r) => (r.t >= from ? n + r.i + r.cw + r.o : n), 0)
    day.setDate(day.getDate() + 1)
    if (used >= open.dailyTokens) why.push(`the daily token budget is used up (${used} of ${open.dailyTokens} tokens); it resets ${when(day.getTime())}`)
  }
  for (const [name, reading, w] of [['5-hour', five, lines.five], ['weekly', week, lines.week]] as const) {
    if (!reading || reading.usedPct < w.soft) continue
    // An old reading still counts until its window resets; with no reset time, only while it is fresh.
    const { resetsAt } = reading
    if (resetsAt !== null ? resetsAt > now : readingAt !== null && now - readingAt <= STALE_MS)
      why.push(`the ${name} reading is at ${Math.round(reading.usedPct)}%, at or over ${reserveText(w)}; ${resetsAt !== null ? `it resets ${when(resetsAt)}` : 'its reset time is not known'}`)
  }
  if (open.weeklyPace !== false) {
    const pace = weekPace(week, now)
    if (!('na' in pace) && pace.usedPct >= pace.allowedPct) {
      // Pace is not n/a, so the week has a reset time. Before midnight the window resets and the pace starts over.
      const resetsAt = week?.resetsAt ?? 0
      const midnight = new Date(now)
      midnight.setHours(24, 0, 0, 0)
      const more = resetsAt <= midnight.getTime() ? `the week resets ${when(resetsAt)}, which allows more` : 'it allows more at midnight'
      why.push(`the week meter is ahead of the daily pace (${Math.round(pace.usedPct)}% used, ${Math.round(pace.allowedPct)}% allowed by the end of today); ${more}`)
    }
  }
  return why.length ? why.join('; ') : null
}
