// Will a task fit in what is left of the plan? Claude Code reports plan use only as a whole percentage of the
// 5-hour and weekly windows (account-wide: the user's own Claude use moves it too), never in tokens. So Jarvis
// learns roughly how many of its own tokens move the 5-hour figure by 1%, from readings taken as its sessions run,
// and sizes every estimate by what past estimates really used. Other use in the same window makes each 1% look cheaper in Jarvis tokens than it is,
// which errs on the safe side.
import { fmtTokens, MARGIN, MIN_RATIO, taskNeed } from './calibration.ts'
import { reserveText } from './planGuard.ts'

export interface Reading {
  at: number
  /** Which app run took it: token counts restart with the app. */
  run: string
  fivePct: number | null
  fiveResets: number | null
  weekPct: number | null
  /** Jarvis's own tokens so far this run (new input, newly cached and output, all sessions). */
  tokens: number
}

/** Never plan past this share of a window: the readings lag and are whole percents. */
export const CEILING = 90
/** A reading older than this says nothing about now. */
export const STALE_MS = 60 * 60_000

/** Jarvis tokens per 1% of the 5-hour window, from pairs of readings in the same run and window; null until known. */
export function tokensPerPct(readings: Reading[], window: 'five' | 'week' = 'five'): number | null {
  const ratios: number[] = []
  const rs = [...readings].sort((a, b) => a.at - b.at)
  for (let i = 1; i < rs.length; i++) {
    const a = rs[i - 1]
    const b = rs[i]
    if (a.run !== b.run) continue
    // The weekly figure carries no reset time in a reading: a reset shows as a drop, which the step test below skips.
    if (window === 'five' ? a.fivePct === null || b.fivePct === null || a.fiveResets !== b.fiveResets : a.weekPct === null || b.weekPct === null) continue
    const dPct = window === 'five' ? b.fivePct! - a.fivePct! : b.weekPct! - a.weekPct!
    const dTok = b.tokens - a.tokens
    // Whole-percent readings: a step of 2 or more keeps the rounding error under a half.
    if (dPct >= 2 && dTok > 0) ratios.push(dTok / dPct)
  }
  if (ratios.length < 2) return null
  ratios.sort((x, y) => x - y)
  return Math.round(ratios[Math.floor(ratios.length / 2)])
}

export interface FitInput {
  now: number
  fivePct: number | null
  fiveResets: number | null
  weekPct: number | null
  readingAt: number | null
  estimateTokens: number
  /** Tokens running leads are likely still to use (what is left of their estimates, scaled by the learned ratio). */
  committedTokens: number
  /** How committedTokens was made up, for the message. */
  committedNote: string
  /** The learned median actual / estimate ratio for this kind of task; null until learned. */
  learned: number | null
  /** Where the learned ratio comes from, or why there is none. */
  learnedBasis: string
  perPct: number | null
  /** Reserve lines from planGuard; default to CEILING and 95. */
  ceilingFive?: number
  ceilingWeek?: number
  /** The reserve lines leads should have stopped by, when they sit above the ceilings; only worded, never planned to. */
  lineFive?: number
  lineWeek?: number
}

export interface Fit {
  /** yes: start it; no: do not start it as it is; unknown: no usable reading, start with care. */
  fits: 'yes' | 'no' | 'unknown'
  /** One or two sentences for the Director. */
  why: string
  /** When the 5-hour window resets, ms, if known. */
  resetsAt: number | null
}

const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

export function checkFit(f: FitInput): Fit {
  const resetsAt = f.fiveResets
  if (f.readingAt === null || f.now - f.readingAt > STALE_MS || f.fivePct === null)
    return { fits: 'unknown', why: 'No recent plan reading, so Jarvis cannot tell what is left. Start small and check usage soon.', resetsAt }
  const ceilingFive = f.ceilingFive ?? CEILING
  const ceilingWeek = f.ceilingWeek ?? 95
  if (f.weekPct !== null && f.weekPct >= ceilingWeek)
    return { fits: 'no', why: `The weekly limit is at ${Math.round(f.weekPct)}%, at or past ${reserveText({ soft: ceilingWeek, line: f.lineWeek })}. Only urgent work should start before it resets.`, resetsAt }
  const fiveText = reserveText({ soft: ceilingFive, line: f.lineFive })
  const early = f.lineFive !== undefined && f.lineFive !== ceilingFive
  if (f.fivePct >= ceilingFive)
    return { fits: 'no', why: `The 5-hour window is at ${Math.round(f.fivePct)}%, at or past ${fiveText}${resetsAt ? `${early ? '; the window resets at' : ' until'} ${hhmm(resetsAt)}` : ''}.`, resetsAt }
  const own = taskNeed(f.estimateTokens, f.learned)
  const need = own + f.committedTokens
  const ratio = f.learned === null ? 'ratio not learned yet, plain estimate' : `learned ${Math.max(MIN_RATIO, f.learned).toFixed(2)} from ${f.learnedBasis}`
  const made = `estimate ${fmtTokens(f.estimateTokens)} × ${ratio} + ${Math.round(MARGIN * 100)}% margin`
  const leads = `running leads likely still to use ${fmtTokens(f.committedTokens)} (${f.committedNote})`
  if (f.perPct) {
    const needPct = need / f.perPct
    const room = ceilingFive - f.fivePct
    const tokensLeft = Math.round(room * f.perPct)
    if (needPct > room)
      return {
        fits: 'no',
        why: `It needs about ${Math.round(needPct)}% of the 5-hour window (~${fmtTokens(own)} for the task: ${made}; ${leads}), and only about ${Math.round(room)}% is left before ${early ? fiveText : 'the reserve line'} (roughly ${fmtTokens(tokensLeft)} Jarvis tokens)${resetsAt ? `; the window resets at ${hhmm(resetsAt)}` : ''}.`,
        resetsAt
      }
    return { fits: 'yes', why: `About ${Math.round(needPct)}% of the 5-hour window (~${fmtTokens(own)} for the task: ${made}; ${leads}); about ${Math.round(room)}% is left.`, resetsAt }
  }
  // Not calibrated yet: only refuse a large task late in a window.
  if (f.fivePct >= 70 && need > 500_000)
    return { fits: 'no', why: `The 5-hour window is at ${Math.round(f.fivePct)}% and this is a large task; Jarvis has not yet learned how far its tokens move the limit, so it is playing safe${resetsAt ? ` (resets ${hhmm(resetsAt)})` : ''}.`, resetsAt }
  return { fits: 'yes', why: `The 5-hour window is at ${Math.round(f.fivePct)}%. Jarvis has not yet learned how far its tokens move the limit, so this is a rough check.`, resetsAt }
}
