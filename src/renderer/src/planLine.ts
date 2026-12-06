// What the main screen says about the plan-limit safeguard. Readings are the real ones; an unreadable value is the
// reading note, never a made-up number.
import type { PlanView } from '../../shared/planTypes.ts'

const NEAR = 5

/** One window's sentence: what it reads, what happens at the line, and where leads stop when that differs. */
const windowLine = (name: string, pct: number, w: PlanView['five']): string => {
  const stop = w.line === undefined || w.line === w.soft ? '' : `; leads stop by ${w.line}%`
  return `${name} plan use ${Math.round(pct)}%. At ${w.soft}% Jarvis stops starting new work and winds the leads down${stop}, keeping the rest of your plan in reserve.`
}

/** The text for the plan line; '' when there is nothing to say. */
export function planLine(p: PlanView | null | undefined): string {
  if (!p) return ''
  const parts: string[] = []
  if (p.held) {
    const why = (p.reason ?? '').trim() || 'no reason recorded'
    const stated = /[.!?]$/.test(why) ? why : `${why}.`
    // The core's own reasons already start with "Paused" ("Paused by the user."); do not say it twice.
    parts.push(/^paused\b/i.test(stated) ? stated : `Paused: ${stated}`)
    if (p.hard) parts.push('Hard line reached.')
    if (p.resetTold) parts.push('The limit has reset.')
    // The live reading, only when it can be trusted; a stale or missing one gets the n/a note below instead.
    if (p.readingNote === null) {
      const now: string[] = []
      if (p.five.pct !== null) now.push(`5-hour ${Math.round(p.five.pct)}%`)
      if (p.week.pct !== null) now.push(`weekly ${Math.round(p.week.pct)}%`)
      if (now.length) parts.push(`Plan use now: ${now.join(', ')}.`)
    }
    if (p.queuedHeld > 0) parts.push(`${p.queuedHeld} queued start${p.queuedHeld === 1 ? '' : 's'} held.`)
  } else {
    if (p.five.pct !== null && p.five.pct >= p.five.soft - NEAR) parts.push(windowLine('5-hour', p.five.pct, p.five))
    if (p.week.pct !== null && p.week.pct >= p.week.soft - NEAR) parts.push(windowLine('Weekly', p.week.pct, p.week))
  }
  if (p.readingNote) parts.push(p.readingNote)
  return parts.join(' ')
}

// The core's replies to Pause / Resume (src/main/core.ts pausePlan, resumePlan, releaseHold), in plain words.
const RESUMED =
  /^(?:Resumed|Lifted)\. Queued starts (?:now due|released): (.+?)\.(?: New goals typed now: (.+?)\.)?(?: New goals still held: (.+?)\.)?(?: The (5-hour|weekly) reading is (?:still over the reserve line at (\d+)%|at (\d+)%, still past (?:the reserve line of (\d+)%|(\d+)%, where winding down starts[^;]*)); the hold will come back on the next check\.)?$/

/**
 * What to show under the buttons after Pause / Resume: the core's reply in plain words, or '' when the plan line
 * above already says it. Text it does not know passes through unchanged.
 */
export function afterAction(reply: string, plan?: PlanView | null): string {
  const text = reply.trim()
  if (text === 'Nothing is paused.' || /^Paused\. .*Nothing starts until you resume\.$/.test(text)) return ''
  const m = RESUMED.exec(text)
  if (!m) return reply
  const [, due, typed, stillHeld, window, over1, over2, line1, soft2] = m
  const goals = typed ? ` New goals typed now: ${typed}.` : stillHeld ? ` New goals still held: ${stillHeld}.` : ''
  if (window) {
    const w = window === '5-hour' ? plan?.five : plan?.week
    const at = over1 ?? over2
    const stop = line1 ?? soft2 ?? (w ? String(w.soft) : null)
    const past = stop ? `the stop line of ${stop}%` : 'its stop line'
    return `Running again, but ${window} use is at ${at}%, past ${past}, so Jarvis will pause again at its next check.${goals}`
  }
  const starting = due === 'none' ? '' : ` Starting now: ${due}.`
  const out = `Running again.${starting}${goals}`
  return out === 'Running again.' ? '' : out
}
