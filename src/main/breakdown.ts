// Roll-ups of the usage ledger (ledger.ts): by source, biggest turns, biggest tasks, and each source's rough share of
// the plan's 5-hour and weekly figures. Tokens here are new input + newly cached + output, the same count as the
// learned tokens-per-1% rate (fit.ts) and the task estimates; cache reads are shown apart. Pure functions, no I/O.
import { leadSrc, type PromptRow, type Row, type Run } from './ledger.ts'

export const FIVE_H = 5 * 3_600_000
export const WEEK = 7 * 24 * 3_600_000

/** Tokens that count against the plan the way estimates do: fresh input, newly cached, output. */
export const billable = (r: Pick<Row, 'i' | 'cw' | 'o'>): number => r.i + r.cw + r.o

export interface SrcLine {
  src: string
  tokens: number
  /** Of `tokens`, what the source's sub-agents used. */
  sub: number
  cacheRead: number
  calls: number
  models: Record<string, number>
}
export interface TurnLine {
  at: number
  tokens: number
  model: string
  /** Context size at the last call of the turn: fresh input + cache read + cache write. */
  context: number
  toolCalls: number
  promptChars: number | null
  event: boolean
  calls: number
}
export interface TaskLine {
  taskId: string
  lead: string
  goalChars: number
  model: string | null
  effort: string | null
  estimate: number | null
  /** By the lead itself and by its sub-agents, from the ledger. */
  own: number
  sub: number
  outcome: string
}
export interface WindowView {
  label: string
  from: number
  to: number
  /** Set when the window could only be approximated, and why. */
  note?: string
  total: number
  cacheRead: number
  sources: SrcLine[]
  turns: TurnLine[]
  tasks: TaskLine[]
}
export interface ShareLine {
  src: string
  tokens: number
  /** Percentage points of the window; null when it cannot be worked out. */
  pct: number | null
}
export interface ShareWin {
  label: string
  /** The plan's own figure for the window, a whole percent; null when unreadable. */
  usedPct: number | null
  perPct: number | null
  lines: ShareLine[]
  /** What the shares do not explain: use from sessions Jarvis does not run. */
  notVisiblePct: number | null
  /** Why a figure is n/a, as `n/a (CODE): reason`; absent when everything could be worked out. */
  na?: string
}
export interface Report {
  today: WindowView
  five: WindowView
  share: { five: ShareWin; week: ShareWin }
  rough: string
}

export interface TaskEvent {
  kind?: string
  at?: string
  taskId?: string
  lead?: string
  goal?: string
  /** The user's own words that started the task; absent on tasks recorded before Jarvis kept them. */
  request?: string
  estimate?: { tokens?: number }
  model?: string
  effort?: string
  outcome?: string
}

export interface Context {
  now: number
  /** The plan's own readings, as planLimits() gives them. */
  limits: { fiveHour: { usedPct: number; resetsAt: number | null } | null; sevenDay: { usedPct: number; resetsAt: number | null } | null } | null
  perPctFive: number | null
  perPctWeek: number | null
  /** The parsed lines of tasks.jsonl. */
  tasks: TaskEvent[]
}

/** A brief or recap run's rows carry the folder label `brief`; the noted runs say which kind it was. */
export function labelOf(r: Row, runs: Run[]): string {
  if (r.src !== 'brief') return r.src
  const run = runs.find((x) => r.t >= x.start - 60_000 && r.t <= x.end + 60_000)
  return run ? `brief:${run.kind}` : 'brief'
}

export function bySource(rows: Row[], runs: Run[]): SrcLine[] {
  const m = new Map<string, SrcLine>()
  for (const r of rows) {
    const k = labelOf(r, runs)
    const l = m.get(k) ?? { src: k, tokens: 0, sub: 0, cacheRead: 0, calls: 0, models: {} }
    const n = billable(r)
    l.tokens += n
    if (r.k === 'sub') l.sub += n
    l.cacheRead += r.cr
    l.calls++
    l.models[r.m] = (l.models[r.m] ?? 0) + n
    m.set(k, l)
  }
  return [...m.values()].sort((a, b) => b.tokens - a.tokens)
}

/** The biggest turns of one source's conversation (default the Director), newest model call last. */
export function biggestTurns(rows: Row[], prompts: PromptRow[], src = 'director', n = 5): TurnLine[] {
  const p = new Map(prompts.filter((x) => x.src === src).map((x) => [x.tn, x]))
  const g = new Map<string, Row[]>()
  for (const r of rows) if (r.src === src && r.tn && r.k !== 'sub') g.set(r.tn, [...(g.get(r.tn) ?? []), r])
  const out: TurnLine[] = []
  for (const [tn, list] of g) {
    list.sort((a, b) => a.t - b.t)
    const last = list[list.length - 1]
    const pr = p.get(tn)
    out.push({
      at: pr?.t ?? list[0].t, tokens: list.reduce((s, r) => s + billable(r), 0), model: last.m, context: last.i + last.cr + last.cw,
      toolCalls: list.reduce((s, r) => s + r.tc, 0), promptChars: pr?.ch ?? null, event: pr?.ev ?? false, calls: list.length
    })
  }
  return out.sort((a, b) => b.tokens - a.tokens).slice(0, n)
}

/** One task's time window: from its start to its end, the lead's next start, or now. */
export interface TaskSpan {
  start: TaskEvent
  end?: TaskEvent
  /** The ledger source of its lead. */
  src: string
  t0: number
  t1: number
  outcome: string
}

export function taskSpans(events: TaskEvent[], now: number): TaskSpan[] {
  const starts = events.filter((e) => e.kind === 'task-start' && e.taskId && e.lead && e.at)
  const ends = new Map(events.filter((e) => e.kind === 'task-end' && e.taskId).map((e) => [e.taskId!, e]))
  return starts.map((s) => {
    const t0 = Date.parse(s.at!)
    const end = ends.get(s.taskId!)
    const next = starts.filter((x) => x.lead === s.lead && Date.parse(x.at!) > t0).map((x) => Date.parse(x.at!)).sort((a, b) => a - b)[0]
    const t1 = Math.min(end?.at ? Date.parse(end.at) : Infinity, next ?? Infinity, now)
    return { start: s, end, src: leadSrc(String(s.lead)), t0, t1, outcome: end?.outcome ?? (next ? 'redirected' : 'running') }
  })
}

/** Each lead task against its estimate, with the tokens the ledger saw between its start and end. */
export function taskLines(events: TaskEvent[], rows: Row[], from: number, to: number, now: number): TaskLine[] {
  const out: TaskLine[] = []
  for (const { start: s, src, t0, t1, outcome } of taskSpans(events, now)) {
    let own = 0
    let sub = 0
    for (const r of rows) {
      if (r.src !== src || r.t < Math.max(t0, from) || r.t > Math.min(t1, to)) continue
      if (r.k === 'sub') sub += billable(r)
      else own += billable(r)
    }
    if (own + sub === 0) continue
    out.push({
      taskId: s.taskId!, lead: src, goalChars: (s.goal ?? '').length, model: s.model ?? null, effort: s.effort ?? null,
      estimate: typeof s.estimate?.tokens === 'number' ? s.estimate.tokens : null, own, sub, outcome
    })
  }
  return out.sort((a, b) => b.own + b.sub - (a.own + a.sub))
}

function windowView(label: string, from: number, to: number, c: Context, rows: Row[], prompts: PromptRow[], runs: Run[], note?: string): WindowView {
  const inWin = rows.filter((r) => r.t >= from && r.t <= to)
  return {
    label, from, to, note,
    total: inWin.reduce((s, r) => s + billable(r), 0),
    cacheRead: inWin.reduce((s, r) => s + r.cr, 0),
    sources: bySource(inWin, runs),
    turns: biggestTurns(inWin, prompts),
    tasks: taskLines(c.tasks, rows, from, to, c.now).slice(0, 5)
  }
}

const na = (code: string, why: string): string => `n/a (${code}): ${why}`

/** Each source's rough share of one plan window: its tokens over the learned tokens per 1% of that window. */
export function shareOf(label: string, lim: { usedPct: number; resetsAt: number | null } | null, span: number, perPct: number | null, rateCode: string, rateWhy: string, rows: Row[], runs: Run[], now: number): ShareWin {
  const base: ShareWin = { label, usedPct: lim ? lim.usedPct : null, perPct, lines: [], notVisiblePct: null }
  if (!lim) return { ...base, na: na('LIMIT-NO-READING', `Claude Code has not reported the ${label} figure, so there is no window to share out.`) }
  if (lim.resetsAt === null) return { ...base, na: na('LIMIT-NO-RESET-TIME', `the ${label} reading has no reset time, so its window start is unknown.`) }
  const from = lim.resetsAt - span
  const lines = bySource(rows.filter((r) => r.t >= from && r.t <= now), runs).map((l) => ({ src: l.src, tokens: l.tokens, pct: perPct ? l.tokens / perPct : null }))
  if (!perPct) return { ...base, lines, na: na(rateCode, rateWhy) }
  const seen = lines.reduce((s, l) => s + (l.pct ?? 0), 0)
  const rest = lim.usedPct - seen
  if (rest < 0) return { ...base, lines, na: na('SHARES-EXCEED-READING', `the shares add up to ${seen.toFixed(1)}% but the plan says ${Math.round(lim.usedPct)}%; the learned rate is rough, so the remainder is unknown.`) }
  return { ...base, lines, notVisiblePct: rest }
}

export function report(rows: Row[], prompts: PromptRow[], runs: Run[], c: Context): Report {
  const d = new Date(c.now)
  d.setHours(0, 0, 0, 0)
  const fiveLim = c.limits?.fiveHour ?? null
  const fiveFrom = fiveLim?.resetsAt != null ? fiveLim.resetsAt - FIVE_H : c.now - FIVE_H
  const fiveNote = fiveLim?.resetsAt != null ? undefined : 'n/a (LIMIT-NO-RESET-TIME): the 5-hour window start is not known, so this shows the last 5 hours.'
  return {
    today: windowView('Today', d.getTime(), c.now, c, rows, prompts, runs),
    five: windowView('This 5-hour window', fiveFrom, c.now, c, rows, prompts, runs, fiveNote),
    share: {
      five: shareOf('5-hour', fiveLim, FIVE_H, c.perPctFive, 'RATE-NOT-LEARNED', 'Jarvis has not yet learned how many of its tokens move the 5-hour figure by 1%.', rows, runs, c.now),
      week: shareOf('weekly', c.limits?.sevenDay ?? null, WEEK, c.perPctWeek, 'WEEK-RATE-NOT-LEARNED', 'Jarvis has not yet learned how many of its tokens move the weekly figure by 1%; the weekly figure moves slowly, so this takes days.', rows, runs, c.now)
    },
    rough: 'Shares are rough: the plan reports whole percents, and the rate is learned from Jarvis readings.'
  }
}

export const tok = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
export const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
export const short = (m: string): string => m.replace(/^claude-/, '')

/** The breakdown as short plain text, for the `usage` tool. */
export function formatReport(r: Report, which: 'today' | 'window'): string {
  const w = which === 'today' ? r.today : r.five
  const lines: string[] = [`${w.label} (from ${hhmm(w.from)}): ${tok(w.total)} tokens (new input + newly cached + output), ${tok(w.cacheRead)} more read from cache.`]
  if (w.note) lines.push(w.note)
  if (!w.sources.length) lines.push('No Jarvis sessions used tokens in this window.')
  else {
    lines.push('By source:')
    for (const s of w.sources.slice(0, 12)) lines.push(`- ${s.src}: ${tok(s.tokens)}${s.sub ? ` (${tok(s.sub)} by sub-agents)` : ''}, ${s.calls} calls, ${Object.keys(s.models).map(short).join('/')}`)
    if (w.sources.length > 12) lines.push(`- ${w.sources.length - 12} smaller sources not listed`)
  }
  if (w.turns.length) {
    lines.push('Biggest main-session turns:')
    for (const t of w.turns) lines.push(`- ${hhmm(t.at)}: ${tok(t.tokens)} on ${short(t.model)}, context ${tok(t.context)}, ${t.toolCalls} tool calls, prompt ${t.promptChars === null ? 'n/a' : `${t.promptChars} chars`}${t.event ? ' (event)' : ''}`)
  }
  if (w.tasks.length) {
    lines.push('Biggest lead tasks:')
    for (const t of w.tasks)
      lines.push(`- ${t.taskId}: ${t.lead} (${t.outcome}): ${tok(t.own + t.sub)} (lead ${tok(t.own)}, sub-agents ${tok(t.sub)}) against estimate ${t.estimate === null ? 'n/a' : tok(t.estimate)}; goal ${t.goalChars} chars, ${t.model ?? 'n/a'}${t.effort ? `/${t.effort}` : ''}`)
  }
  for (const s of [r.share.five, r.share.week]) {
    if (s.na) lines.push(`Share of ${s.label} figure: ${s.na}`)
    if (!s.lines.length || s.perPct === null) continue
    lines.push(`Share of ${s.label} figure (${s.usedPct === null ? 'n/a' : `${Math.round(s.usedPct)}%`} used, rough): ${s.lines.slice(0, 6).map((l) => `${l.src} ${l.pct === null ? 'n/a' : `${l.pct.toFixed(1)}%`}`).join(', ')}${s.notVisiblePct !== null ? `, not visible to Jarvis ${s.notVisiblePct.toFixed(1)}%` : ''}.`)
  }
  lines.push(r.rough)
  return lines.join('\n')
}
