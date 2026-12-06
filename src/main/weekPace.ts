// A daily pace on the weekly meter: by the end of today the week may be used only as far as the share of the
// window elapsed by then, so unused days carry over but one day cannot take the whole week. Pure.
import { na } from './debrief.ts'

const DAY = 86_400_000
const WEEK = 7 * DAY

export type WeekPace = { usedPct: number; allowedPct: number; daysLeft: number; line: string } | { na: string }

export function weekPace(week: { usedPct: number; resetsAt: number | null } | null, now: number): WeekPace {
  if (!week) return { na: na('WEEK-PACE-NA', 'the week meter has no reading') }
  const { usedPct, resetsAt } = week
  if (resetsAt === null) return { na: na('WEEK-PACE-NA', 'the week meter gives no reset time') }
  if (resetsAt <= now) return { na: na('WEEK-PACE-NA', 'the week meter reading is from a window that has already reset') }
  const midnight = new Date(now)
  midnight.setHours(24, 0, 0, 0)
  const end = Math.min(midnight.getTime(), resetsAt)
  // A reset more than a week away (rounded readings) must not put the window start after now.
  const start = Math.min(resetsAt - WEEK, now)
  const allowedPct = Math.min(100, Math.max(0, ((end - start) / WEEK) * 100))
  const daysLeft = Math.round(((resetsAt - now) / DAY) * 10) / 10
  const line = `Weekly pace: ${Math.round(usedPct)}% of the week used; up to ${Math.round(allowedPct)}% by the end of today; ${daysLeft} days to the reset.`
  return { usedPct, allowedPct, daysLeft, line }
}
