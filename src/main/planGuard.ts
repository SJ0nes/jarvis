// The plan-limit safeguard, as pure logic: where the reserve lines sit, when Jarvis holds work, what it may do at the
// hard line, and whether the PC is safe to shut down. No I/O and no clock reads (`now` comes in) so every rule can be
// tested. Wiring it to the sessions is core.ts's job. The user lifts a hold; the one exception is a
// reserve hold on the 5-hour window, which stepPlan lifts once a fresh reading taken after the reset is under the soft line.
import { STALE_MS } from './fit.ts'
import type { ShutReading, ShutRow } from '../shared/planTypes.ts'
import type { GitFacts } from './gitState.ts'

export type { ShutReading, ShutRow }

/**
 * Tokens one running lead needs to wind down (finish the piece, check, commit, write progress).
 * Measured 30 Nov from the usage ledger (fresh input + cache write + output, sub-agents included):
 * 5 lead wind-downs over 3 episodes, at most 104,329 tokens from being told and 177,140 from the
 * episode start. 300k keeps a margin for a lead that carries on after being told, as one did that night.
 */
export const WIND_DOWN_TOKENS = 300_000
/** Tokens the Director needs to say what happened. Measured at most 183,105 over the same 3 episodes; rounded up. */
export const DIRECTOR_TOKENS = 200_000
/** Readings lag and are whole percents. */
export const LAG_PCT = 2

/** `soft`: where the hold and the wind-down start. `line`: the reserve line leads should have stopped by. */
export interface Window {
  soft: number
  hard: number
  line: number
}

export interface Lines {
  five: Window
  week: Window
  why: string
}

/** How a window's lines are worded, after "past" or "under". */
export function reserveText({ soft, line }: { soft: number; line?: number }): string {
  return line === undefined || line === soft ? `the reserve line of ${soft}%` : `${soft}%, where winding down starts so leads stop by the reserve line of ${line}%`
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))
const known = (n: number | null): n is number => n !== null && Number.isFinite(n) && n > 0
export const validSetting = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 50 && n <= 98
/** Whether each window's derived line comes from a learned ratio; the weekly one may borrow the 5-hour ratio (see reserveLines). */
export const learnedWindows = (perPctFive: number | null, perPctWeek: number | null): { five: boolean; week: boolean } => ({ five: known(perPctFive), week: known(perPctFive) || known(perPctWeek) })
/** Hard line: halfway from the soft line to 100, never above 99. */
const hardOf = (soft: number): number => Math.min(99, soft + Math.ceil((100 - soft) / 2))

/** A wind-down start the user set: a whole number from 1 up to the reserve line itself. */
export const validWind = (n: unknown, line: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= line

export function reserveLines(i: {
  perPctFive: number | null
  perPctWeek: number | null
  leads: number
  setting?: { fivePct?: number; weekPct?: number; fiveWindPct?: number; weekWindPct?: number }
}): Lines {
  const leads = Math.max(i.leads, 1)
  const reservePct = (per: number): number => Math.ceil((leads * WIND_DOWN_TOKENS + DIRECTOR_TOKENS) / per) + LAG_PCT
  const basis = `learned ratio and ${leads} lead${leads === 1 ? '' : 's'}`
  /** A set line: winding down starts where the user set it (never above the line), or at the line itself. */
  const fromSetting = (line: number, windPct: unknown): { w: Window; why: string } => {
    const soft = validWind(windPct, line) ? windPct : line
    return { w: { soft, hard: line, line }, why: `from your setting; winding down starts at ${soft === line ? 'the line' : `${soft}%`}` }
  }
  /** An unset line is derived; a wind-down point the user set still applies when it is lower. */
  const derived = (line: number, why: string, windPct: unknown): { w: Window; why: string } => {
    const soft = validWind(windPct, 100) ? Math.min(windPct, line) : line
    return { w: { soft, hard: hardOf(line), line }, why }
  }
  const perFive = known(i.perPctFive) ? i.perPctFive : 0
  const five = validSetting(i.setting?.fivePct)
    ? fromSetting(i.setting.fivePct, i.setting.fiveWindPct)
    : perFive > 0
      ? derived(clamp(100 - reservePct(perFive), 70, 88), `from the ${basis}`, i.setting?.fiveWindPct)
      : derived(80, 'ratio not learned yet', i.setting?.fiveWindPct)
  // 1% of a week cannot cost fewer tokens than 1% of 5 hours, and the learned weekly ratio is polluted, so take the larger.
  const perWeek = Math.max(known(i.perPctWeek) ? i.perPctWeek : 0, perFive)
  const week = validSetting(i.setting?.weekPct)
    ? fromSetting(i.setting.weekPct, i.setting.weekWindPct)
    : perWeek > 0
      ? derived(clamp(100 - reservePct(perWeek), 85, 95), `from the ${basis}`, i.setting?.weekWindPct)
      : derived(90, 'ratio not learned yet', i.setting?.weekWindPct)
  return {
    five: five.w,
    week: week.w,
    why: `The 5-hour reserve line is ${five.w.line}% (${five.why}) and the weekly line is ${week.w.line}% (${week.why}).`
  }
}

export interface PlanHold {
  by: 'reserve' | 'user'
  at: number
  reason: string
  window: 'five' | 'week' | null
  resetsAt: number | null
  hard: boolean
  wound: { lead: string; at: number }[]
  interrupted: string[]
  resetTold: boolean
  /** The user pressed pause during a reserve hold: it then never lifts itself. */
  userPaused?: boolean
  /** Which reading crossed its hard line; 'week' whenever the weekly one did, on any step. A 5-hour hold marked 'week' does not wake the Director at its reset (see wakesAtReset). */
  hardWindow?: 'five' | 'week'
}

/** The wind-down point (soft) of each window the user resumed past: that window holds again only at its stop line (whatever its point is now), until a fresh reading goes under the stored point or the user changes the point (core clears it). */
export interface Resumed {
  five?: number
  week?: number
}

/** Check a parsed resume marker; anything malformed gives none, and only finite numbers are kept. */
export function loadResumed(raw: unknown): Resumed {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const o = raw as Record<string, unknown>
  return { ...(isNum(o.five) ? { five: o.five } : {}), ...(isNum(o.week) ? { week: o.week } : {}) }
}

/** The marker to save when the user resumes: each window whose usable reading is at or past its wind-down point; with no usable reading, only the held window. */
export function resumedAt(lines: Lines, fivePct: number | null, weekPct: number | null, usable: boolean, hold: PlanHold | null): Resumed {
  const r: Resumed = {}
  if (usable) {
    if (fivePct !== null && fivePct >= lines.five.soft) r.five = lines.five.soft
    if (weekPct !== null && weekPct >= lines.week.soft) r.week = lines.week.soft
  } else if (hold?.window) r[hold.window] = lines[hold.window].soft
  return r
}

export type PlanAction = { kind: 'hold'; reason: string } | { kind: 'hard'; reason: string } | { kind: 'reset'; reason: string } | { kind: 'lift'; reason: string }

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Check a parsed hold file; anything malformed gives null (no hold) rather than a half-trusted one. */
export function loadHold(raw: unknown): PlanHold | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (o.by !== 'reserve' && o.by !== 'user') return null
  if (!isNum(o.at) || typeof o.reason !== 'string' || typeof o.hard !== 'boolean') return null
  if (o.window !== null && o.window !== 'five' && o.window !== 'week') return null
  if (o.resetsAt !== null && !isNum(o.resetsAt)) return null
  if (o.wound !== undefined && !Array.isArray(o.wound)) return null
  if (o.interrupted !== undefined && !Array.isArray(o.interrupted)) return null
  const wound = ((o.wound as unknown[] | undefined) ?? []).flatMap((w) => {
    const x = w as { lead?: unknown; at?: unknown } | null
    return x && typeof x.lead === 'string' && isNum(x.at) ? [{ lead: x.lead, at: x.at }] : []
  })
  const interrupted = ((o.interrupted as unknown[] | undefined) ?? []).filter((s): s is string => typeof s === 'string')
  return { by: o.by, at: o.at, reason: o.reason, window: o.window, resetsAt: o.resetsAt, hard: o.hard, wound, interrupted, resetTold: o.resetTold === true, ...(o.userPaused === true ? { userPaused: true } : {}), ...(o.hardWindow === 'five' || o.hardWindow === 'week' ? { hardWindow: o.hardWindow } : {}) }
}

export interface StepInput {
  now: number
  fivePct: number | null
  fiveResets: number | null
  weekPct: number | null
  readingAt: number | null
  lines: Lines
}

const copyHold = (h: PlanHold): PlanHold => ({ ...h, wound: h.wound.map((w) => ({ ...w })), interrupted: [...h.interrupted] })

export function stepPlan(hold: PlanHold | null, i: StepInput, resumed: Resumed = {}): { hold: PlanHold | null; actions: PlanAction[]; resumed: Resumed } {
  const actions: PlanAction[] = []
  // A stale reading says nothing about now: it may not start a hold, but a passed reset time is a clock fact.
  const usable = i.readingAt !== null && i.now - i.readingAt <= STALE_MS
  const fp = usable ? i.fivePct : null
  const wp = usable ? i.weekPct : null
  const { five, week } = i.lines
  // A marker stays until a fresh reading is under its stored value (core drops it when the user changes that window's wind-down point).
  // While it stays, the window is measured against its stop line, whatever the wind-down point is now.
  const keep = (k: 'five' | 'week', p: number | null): [] | [[string, number]] => {
    const m = resumed[k]
    return m !== undefined && !(p !== null && p < m) ? [[k, m]] : []
  }
  const left: Resumed = Object.fromEntries([...keep('five', fp), ...keep('week', wp)])
  let h = hold ? copyHold(hold) : null
  let created = false
  const stopOnly = (k: 'five' | 'week'): boolean => left[k] !== undefined
  if (!h) {
    const fiveOver = fp !== null && fp >= (stopOnly('five') ? five.hard : five.soft)
    const weekOver = wp !== null && wp >= (stopOnly('week') ? week.hard : week.soft)
    if (fiveOver || weekOver) {
      const win: 'five' | 'week' = fiveOver ? 'five' : 'week'
      const pct = Math.round(win === 'five' ? fp! : wp!)
      const w = win === 'five' ? five : week
      const where = stopOnly(win) ? `at the stop line of ${w.hard}%` : `past ${reserveText(w)}`
      const reason = `The ${win === 'five' ? '5-hour' : 'weekly'} reading is at ${pct}%, ${where}.`
      h = { by: 'reserve', at: i.now, reason, window: win, resetsAt: win === 'five' ? i.fiveResets : null, hard: false, wound: [], interrupted: [], resetTold: false }
      created = true
      actions.push({ kind: 'hold', reason })
    }
  }
  if (!h) return { hold: null, actions, resumed: left }
  const fiveHard = fp !== null && fp >= five.hard
  const weekHard = wp !== null && wp >= week.hard
  if (!h.hard && (fiveHard || weekHard)) {
    h.hard = true
    const w = fiveHard ? five : week
    const passed = w.hard === w.line ? `at or past the reserve line of ${w.line}%` : `past the hard line of ${w.hard}%`
    actions.push({ kind: 'hard', reason: `The ${fiveHard ? '5-hour' : 'weekly'} reading is at ${Math.round(fiveHard ? fp! : wp!)}%, ${passed}.` })
  }
  // The weekly reading wins: it is the limit that will not reset at the 5-hour reset, on the first hard step or any later one.
  if (h.hard && weekHard) h.hardWindow = 'week'
  else if (h.hard && fiveHard && !h.hardWindow) h.hardWindow = 'five'
  // The one self-lift: a reserve hold on the 5-hour window, once a fresh reading taken after its reset time is under the
  // soft line and the weekly reading is known and not over its own. Never by the clock alone, never a user pause, weekly hold or unreadable-file hold.
  if (!created && selfLifts(h) && usable && i.readingAt! > h.resetsAt! && fp !== null && fp < (stopOnly('five') ? five.hard : five.soft) && wp !== null && wp < (stopOnly('week') ? week.hard : week.soft)) {
    const under = stopOnly('five') ? `the stop line of ${five.hard}%` : reserveText(five)
    return { hold: null, actions: [{ kind: 'lift', reason: `The 5-hour limit reset and the reading is now ${Math.round(fp)}%, under ${under}.` }], resumed: left }
  }
  if (!created && h.by === 'reserve' && !h.resetTold && h.window) {
    const reset =
      h.window === 'five'
        ? (h.resetsAt !== null && i.now >= h.resetsAt) || (fp !== null && fp <= five.soft - 20)
        : wp !== null && wp <= week.soft - 20
    if (reset) {
      h.resetTold = true
      actions.push({ kind: 'reset', reason: `The ${h.window === 'five' ? '5-hour' : 'weekly'} limit has reset.` })
    }
  }
  return { hold: h, actions, resumed: left }
}

/** Whether Jarvis may lift this hold itself (given a fresh low reading after the reset): a reserve hold on the 5-hour window the user did not pause. */
export const selfLifts = (h: PlanHold): boolean => h.by === 'reserve' && !h.userPaused && h.window === 'five' && h.resetsAt !== null

/**
 * Whether the hold's own reset may wake the Director: not for a 5-hour hold the weekly reading took past its hard line,
 * since the weekly limit has not reset. A weekly hold hardened by the 5-hour reading wakes (that limit reset long before),
 * and so does a hard hold saved by an older build that did not record the window, as it did before.
 */
export const wakesAtReset = (h: PlanHold): boolean => !(h.hard && h.window === 'five' && h.hardWindow === 'week')

/** The user pauses everything. An existing reserve hold stays a reserve hold so its reset line still comes, but it is marked so it never lifts itself. */
export function pauseByUser(hold: PlanHold | null, now: number): PlanHold {
  if (hold) return hold.by === 'reserve' ? { ...copyHold(hold), userPaused: true } : copyHold(hold)
  return { by: 'user', at: now, reason: 'Paused by the user.', window: null, resetsAt: null, hard: false, wound: [], interrupted: [], resetTold: false }
}

export const queueHeld = (hold: PlanHold | null): boolean => hold !== null

/** Jarvis never types into, or interrupts, a lead in one of these states. */
export function typeable(f: { status: string; firstPromptPending: boolean; guardPending: boolean; compacting: boolean; exited: boolean; openQuestion?: boolean }): { ok: true } | { ok: false; why: string } {
  if (f.exited) return { ok: false, why: 'it has exited' }
  if (f.openQuestion) return { ok: false, why: 'a question or approval for it is open in the inbox' }
  if (f.firstPromptPending) return { ok: false, why: 'its goal has not gone in yet' }
  if (f.compacting) return { ok: false, why: 'it is compacting for a new goal' }
  if (f.guardPending) return { ok: false, why: 'a refused action waits for approval' }
  if (f.status === 'needs') return { ok: false, why: 'it is showing a question or dialog' }
  return { ok: true }
}

export function windDownMessage(hold: PlanHold, readingLine: string): string {
  const head = hold.by === 'reserve' ? `[From Jarvis, plan reserve] ${readingLine}` : '[From the user, via Jarvis: pause everything]'
  return `${head} Wind down now: finish only the piece in hand or put it back; get the checks green; commit; bring docs/progress.md up to date with where you are and what is left; stop your helpers and background commands; then end your turn and wait. Start nothing new. Jarvis will tell you when to carry on.`
}

/** At the hard line: interrupt only a lead that is plainly between tool calls and safe to type to. */
export function hardStep(f: { atPrompt: boolean | null; toolOpen: boolean | null; typeable: boolean; why?: string; interrupted: boolean }): { do: 'interrupt' | 'wait' | 'leave'; why: string } {
  if (f.atPrompt === true) return { do: 'leave', why: 'at its prompt' }
  if (f.interrupted) return { do: 'leave', why: 'already interrupted once' }
  if (!f.typeable) return { do: 'leave', why: f.why ?? 'it cannot be typed to' }
  if (f.atPrompt === null) return { do: 'leave', why: 'its state cannot be read, so Jarvis does not interrupt' }
  if (f.toolOpen === true) return { do: 'wait', why: 'a tool is running; Jarvis waits for it to finish' }
  if (f.toolOpen === null) return { do: 'leave', why: 'cannot tell whether a tool is running, so Jarvis does not interrupt' }
  return { do: 'interrupt', why: 'between tool calls' }
}

export interface LeadShut {
  id: string
  name: string
  exited: boolean
  atPrompt: boolean | null
  running: number | null
  git: GitFacts | null
  gitAt: number | null
}

function verdictRow(id: string, name: string, no: string[], na: string[]): ShutRow {
  return { id, name, verdict: no.length ? 'no' : na.length ? 'n/a' : 'yes', reasons: [...no, ...na] }
}

export function safeToShutDown(leads: LeadShut[], director: { atPrompt: boolean | null; running: number }, now: number): ShutReading {
  const rows: ShutRow[] = []
  const live = leads.filter((l) => !l.exited)
  for (const l of live) {
    const no: string[] = []
    const na: string[] = []
    if (l.atPrompt === false) no.push('mid-turn')
    else if (l.atPrompt === null) na.push('state not read')
    if (l.running === null) na.push('helpers not read')
    else if (l.running > 0) no.push(`${l.running} helper(s) or command(s) still running`)
    const g = l.git
    if (g === null) na.push('git not read yet')
    else if (g.error) na.push(`git could not be read: ${g.error}`)
    else if (!g.repo) na.push('not a git repository, so changes cannot be checked')
    else if (g.dirty.length > 0 && !(g.headMs !== null && g.newestDirtyMs !== null && g.headMs > g.newestDirtyMs)) {
      const more = g.dirty.length > 3 ? ` (+${g.dirty.length - 3} more)` : ''
      no.push(`uncommitted changes since its last commit: ${g.dirty.slice(0, 3).join(', ')}${more}`)
    }
    rows.push(verdictRow(l.id, l.name, no, na))
  }
  const dno: string[] = []
  const dna: string[] = []
  if (director.atPrompt === false) dno.push('mid-turn')
  else if (director.atPrompt === null) dna.push('state not read')
  if (director.running > 0) dno.push(`${director.running} background task(s)`)
  rows.push(verdictRow('director', 'Director', dno, dna))
  const safe = rows.every((r) => r.verdict === 'yes')
  let summary: string
  if (safe) summary = live.length === 0 ? 'Safe to shut down. No leads running.' : 'Safe to shut down.'
  else {
    const bad = rows.filter((r) => r.verdict !== 'yes').map((r) => (r.verdict === 'n/a' ? `${r.name}: n/a, ${r.reasons[0]}` : `${r.name}: ${r.reasons[0]}`))
    summary = `Not safe to shut down: ${bad.join('; ')}`
  }
  return { safe, rows, summary, at: now }
}

/** The one line the user gets when the limit resets: what was stopped, what is still held, and that nothing restarted. */
export function resetLine(hold: PlanHold, queuedIds: string[]): string {
  const what = hold.window === 'five' ? 'The 5-hour limit' : hold.window === 'week' ? 'The weekly limit' : 'The limit'
  const wound = hold.wound.length ? hold.wound.map((w) => w.lead).join(', ') : 'none'
  const interrupted = hold.interrupted.length ? hold.interrupted.join(', ') : 'none'
  const queued = queuedIds.length ? queuedIds.join(', ') : 'none'
  if (!wakesAtReset(hold)) {
    return `${what} has reset, but the weekly reading went past its hard line and the weekly limit has not reset. Wound down: ${wound}. Interrupted: ${interrupted}. Queued starts still held: ${queued}. Nothing has restarted. ${selfLifts(hold) ? 'Jarvis lifts the hold itself only once a fresh reading has both limits under their reserve lines; you can also say resume, press Resume, or send resume on Discord.' : 'Say resume, press Resume, or send resume on Discord to carry on.'}`
  }
  return `${what} has reset. Wound down: ${wound}. Interrupted: ${interrupted}. Queued starts still held: ${queued}. Nothing has restarted. ${selfLifts(hold) ? 'Jarvis lifts the hold itself once a fresh reading after the reset is under the line; you can also say resume, press Resume, or send resume on Discord.' : 'Say resume, press Resume, or send resume on Discord to carry on.'}`
}
