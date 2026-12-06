// How far the Director's estimates run from what tasks really use, learned from the task record (tasks.jsonl).
// Pure maths: the fit check, the `estimates` tool and the starting sizes all use the same ratio, actual / estimate.

import { existsSync, readFileSync } from 'node:fs'
import { BUDGET_FACTOR, describeHistory } from './checkin.ts'

/** Fewest comparable finished tasks before a ratio is trusted. */
export const MIN_SAMPLES = 5
/** A small honest margin over the learned figure. */
export const MARGIN = 0.15
/** The ratio is never used below this, so a lucky run of small tasks cannot make a big one look free. */
export const MIN_RATIO = 0.25
/** A running lead already past its estimate runs on towards its soft budget: this share of what is left of it is kept back. */
export const OVERRUN_SHARE = 0.5
/** Estimates up to this many tokens count as small. */
export const SMALL_TOKENS = 300_000

export interface Sample {
  /** haiku, sonnet, opus, or unknown. */
  model: string
  /** The lead (project) that ran the task, from its task-start; absent when unknown. */
  project?: string
  estimateTokens: number
  usedTokens: number
  estimateMinutes: number
  usedMinutes: number
  outcome: string
}

export type Field = 'tokens' | 'minutes'

export interface Stats {
  n: number
  median: number | null
  p75: number | null
}

export interface Ratio {
  /** Median actual / estimate; null while not learned. */
  value: number | null
  /** 75th percentile, for sizing a new task rather than expecting an average one. */
  high: number | null
  n: number
  /** Where the figure comes from, or why there is none. */
  basis: string
}

export const sizeBand = (estimateTokens: number): 'small' | 'large' => (estimateTokens <= SMALL_TOKENS ? 'small' : 'large')

export function modelKind(model: unknown): string {
  const m = String(model ?? '').toLowerCase()
  return /opus/.test(m) ? 'opus' : /sonnet/.test(m) ? 'sonnet' : /haiku/.test(m) ? 'haiku' : m || 'unknown'
}

export function ratioStats(values: number[]): Stats {
  if (!values.length) return { n: 0, median: null, p75: null }
  const v = [...values].sort((a, b) => a - b)
  const median = (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2
  return { n: v.length, median, p75: v[Math.min(v.length - 1, Math.ceil(0.75 * v.length) - 1)] }
}

type Ev = Record<string, unknown>
type Budgetish = { minutes?: number; tokens?: number } | undefined

/** One sample per finished task, with its model taken from the matching task-start. */
export function samplesFrom(events: Ev[]): Sample[] {
  const models = new Map<string, unknown>()
  const leads = new Map<string, string>()
  for (const e of events) {
    if (e.kind !== 'task-start' || typeof e.taskId !== 'string') continue
    models.set(e.taskId, e.model)
    if (typeof e.lead === 'string' && e.lead) leads.set(e.taskId, e.lead)
  }
  const out: Sample[] = []
  for (const e of events) {
    if (e.kind !== 'task-end') continue
    const est = e.estimate as Budgetish
    const used = e.used as Budgetish
    if (!est?.tokens || !est.minutes || !used) continue
    out.push({
      model: modelKind(models.get(String(e.taskId))),
      project: leads.get(String(e.taskId)),
      estimateTokens: est.tokens,
      usedTokens: used.tokens ?? 0,
      estimateMinutes: est.minutes,
      usedMinutes: used.minutes ?? 0,
      outcome: String(e.outcome ?? '')
    })
  }
  return out
}

const ratioOf = (s: Sample, f: Field): number => (f === 'tokens' ? s.usedTokens / s.estimateTokens : s.usedMinutes / s.estimateMinutes)

/**
 * Evidence about estimating. A task that ended on its own counts. One cut short (redirected, stopped, interrupted,
 * failed) says little about how big the work was, so it is left out, unless it had already used more than its
 * estimate: then it is proof the estimate was too low, whenever it stopped.
 */
function evidence(samples: Sample[], f: Field): Sample[] {
  return samples.filter((s) => s.outcome === 'done' || s.outcome === 'exited' || ratioOf(s, f) >= 1)
}

/** Fewest evidence samples before a spread is given. */
export const SPREAD_SAMPLES = 10

export interface Spread {
  n: number
  p10: number
  median: number
  p90: number
}

/** The spread of actual / estimate over every evidence sample (not just the latest WINDOW); null with too few. */
export function ratioSpread(samples: Sample[], field: Field): Spread | null {
  const v = evidence(samples, field)
    .map((s) => ratioOf(s, field))
    .sort((a, b) => a - b)
  if (v.length < SPREAD_SAMPLES) return null
  /** Linear interpolation between the two nearest sorted values. */
  const at = (p: number): number => {
    const i = (v.length - 1) * p
    const low = Math.floor(i)
    return v[low] + (v[Math.ceil(i)] - v[low]) * (i - low)
  }
  return { n: v.length, p10: at(0.1), median: at(0.5), p90: at(0.9) }
}

/**
 * Only the latest WINDOW tasks (the record is oldest first) count. Once the Director sizes by the ratio, new tasks run
 * near their estimates; the ratio must follow them within a few tasks instead of staying with the old, wide misses
 * (which would shrink an already calibrated estimate a second time).
 */
export const WINDOW = MIN_SAMPLES
const recent = (a: Sample[]): Sample[] => a.slice(-WINDOW)

const label = (model: string, band: string): string => `${band} ${model} tasks`

/**
 * The learned ratio for a kind of task: the same model and size band if it has enough finished tasks, else the same
 * model, else every finished task; not learned (value null, with the reason) when none has MIN_SAMPLES.
 */
export function learnedRatio(samples: Sample[], field: Field, kind: { model: string; estimateTokens: number; project?: string }): Ratio {
  const ev = evidence(samples, field)
  const band = sizeBand(kind.estimateTokens)
  const mine = kind.project ? recent(ev.filter((s) => s.project === kind.project)) : []
  if (kind.project && mine.length >= MIN_SAMPLES) {
    const st = ratioStats(mine.map((s) => ratioOf(s, field)))
    return { value: st.median, high: st.p75, n: st.n, basis: `${kind.project} tasks, ${st.n} finished` }
  }
  const tiers: { name: string; pick: Sample[] }[] = [
    { name: label(kind.model, band), pick: recent(ev.filter((s) => s.model === kind.model && sizeBand(s.estimateTokens) === band)) },
    { name: `${kind.model} tasks of any size`, pick: recent(ev.filter((s) => s.model === kind.model)) },
    { name: 'all finished tasks', pick: recent(ev) }
  ]
  for (const t of tiers) {
    if (t.pick.length < MIN_SAMPLES) continue
    const st = ratioStats(t.pick.map((s) => ratioOf(s, field)))
    return { value: st.median, high: st.p75, n: st.n, basis: `${t.name}, ${st.n} finished` }
  }
  const have = tiers[2].pick.length
  return { value: null, high: null, n: have, basis: `not learned yet: ${have} of ${MIN_SAMPLES} comparable finished tasks` }
}

const clampRatio = (r: number | null): number => (r === null ? 1 : Math.max(MIN_RATIO, r))

/**
 * Tokens a running lead is likely still to use: what is left of its estimate, times the learned ratio (1 until learned).
 * Past its estimate it can run on to its soft budget, so half of what is left of that is kept back.
 */
export function stillToUse(estimate: number, used: number, ratio: number | null, budget = estimate * BUDGET_FACTOR): number {
  return Math.round(stillExact(estimate, used, ratio, budget))
}
const stillExact = (estimate: number, used: number, ratio: number | null, budget: number): number =>
  used >= estimate ? Math.max(0, budget - used) * OVERRUN_SHARE : (estimate - used) * clampRatio(ratio)

/** Tokens a new task is planned to take: its estimate times the learned median ratio (1 until learned), plus the margin. */
export function taskNeed(estimate: number, ratio: number | null): number {
  return Math.round(estimate * clampRatio(ratio) * (1 + MARGIN))
}

/** 365000 -> "365k", 1200000 -> "1.2M". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}

export interface RunningLead {
  id: string
  estimate: number
  used: number
  ratio: number | null
  /** The lead's soft budget in tokens; twice the estimate when left out. */
  budget?: number
}

/** What running leads are likely still to use, with each lead's working shown. */
export function committedFor(leads: RunningLead[]): { tokens: number; note: string } {
  if (!leads.length) return { tokens: 0, note: 'none running' }
  let sum = 0
  const parts = leads.map((l) => {
    const budget = l.budget ?? l.estimate * BUDGET_FACTOR
    const part = stillExact(l.estimate, l.used, l.ratio, budget)
    sum += part
    if (l.used >= l.estimate)
      return `${l.id}: past its estimate: half of what is left of its budget (${fmtTokens(budget)} - used ${fmtTokens(l.used)} = ${fmtTokens(Math.max(0, budget - l.used))} × ${OVERRUN_SHARE} = ${fmtTokens(part)})`
    const left = `${l.id}: est ${fmtTokens(l.estimate)} - used ${fmtTokens(l.used)} = ${fmtTokens(l.estimate - l.used)}`
    return `${left} × ${l.ratio === null ? '1 (ratio not learned yet)' : clampRatio(l.ratio).toFixed(2)} = ${fmtTokens(part)}`
  })
  return { tokens: Math.round(sum * (1 + MARGIN)), note: `${parts.join('; ')}; plus a ${Math.round(MARGIN * 100)}% margin` }
}

const f2 = (n: number | null): string => (n === null ? 'n/a' : n.toFixed(2))

function cellLine(name: string, picks: { tokens: Sample[]; minutes: Sample[] }): string {
  const part = (f: Field, what: string): string => {
    const ev = picks[f]
    if (ev.length < MIN_SAMPLES) return `${what} n/a (only ${ev.length} of ${MIN_SAMPLES} comparable tasks, not learned yet)`
    const st = ratioStats(ev.map((s) => ratioOf(s, f)))
    return `${what} ${f2(st.median)} (75th percentile ${f2(st.p75)})`
  }
  return `- ${name} (${picks.tokens.length} tasks): ${part('tokens', 'tokens')}, ${part('minutes', 'minutes')}`
}

/** Median actual / estimate by kind (model and size band) and overall, with one line of advice. */
export function calibrationReport(samples: Sample[]): string {
  const tok = evidence(samples, 'tokens')
  const min = evidence(samples, 'minutes')
  const overall = { tokens: recent(tok), minutes: recent(min) }
  const cells = [...new Set(samples.map((s) => `${s.model}|${sizeBand(s.estimateTokens)}`))].sort()
  const lines: string[] = []
  const advice: string[] = []
  for (const c of cells) {
    const [model, band] = c.split('|')
    const inCell = (s: Sample): boolean => s.model === model && sizeBand(s.estimateTokens) === band
    const picks = { tokens: recent(tok.filter(inCell)), minutes: recent(min.filter(inCell)) }
    lines.push(cellLine(`${band} ${model}`, picks))
    if (picks.tokens.length >= MIN_SAMPLES) {
      const m = ratioStats(picks.tokens.map((s) => ratioOf(s, 'tokens'))).median!
      if (m < 0.8) advice.push(`${label(model, band)} have used about ${f2(m)} of your token estimates: size them lower`)
      else if (m > 1.1) advice.push(`${label(model, band)} have used about ${f2(m)} of your token estimates: size them higher`)
    }
  }
  lines.push(cellLine('all kinds', overall))
  for (const p of [...new Set(samples.flatMap((s) => (s.project ? [s.project] : [])))].sort()) {
    const inProj = (s: Sample): boolean => s.project === p
    lines.push(cellLine(`project ${p}`, { tokens: recent(tok.filter(inProj)), minutes: recent(min.filter(inProj)) }))
  }
  if (!advice.length) {
    const all = overall.tokens.length >= MIN_SAMPLES ? ratioStats(overall.tokens.map((s) => ratioOf(s, 'tokens'))).median! : null
    advice.push(
      all === null
        ? `not enough finished tasks of one kind to learn a ratio yet (${MIN_SAMPLES} needed), so size from the starting sizes`
        : `all tasks together have used about ${f2(all)} of your token estimates${all < 0.8 ? ': size them lower' : all > 1.1 ? ': size them higher' : ', so your sizing is about right'}`
    )
  }
  return [
    'Calibration, as actual / estimate (median of finished tasks; multiply a new estimate by it). Tasks cut short (redirected, stopped, interrupted, failed) are left out unless they had already used more than their estimate, so the median may lean high. Minutes include time spent waiting, so read them loosely.',
    ...lines,
    `Advice: ${advice.join('; ')}.`
  ].join('\n')
}

/** What the Director's `estimates` tool returns: the last ten tasks, then the calibration. */
export function estimatesReport(file: string): string {
  if (!existsSync(file)) return describeHistory([])
  const events: Ev[] = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Ev]
      } catch {
        return []
      }
    })
  const history = describeHistory(events.filter((e) => e.kind === 'task-end'))
  return `${history}\n\n${calibrationReport(samplesFrom(events))}`
}
