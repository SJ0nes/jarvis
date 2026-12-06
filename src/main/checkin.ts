// Staying on track (2026-11-23): soft time and token budgets per lead task, an hourly check-in done by code
// (no tokens), and a record of estimates against what tasks really used so the Director's estimates improve.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { transcriptLines } from './leadinfo.ts'
import { advisorSum } from './ledger.ts'
import { turnUsage } from './transcript.ts'

export interface Budget {
  minutes: number
  tokens: number
}

export interface TaskRecord {
  taskId: string
  lead: string
  goal: string
  estimate: Budget
  budget: Budget
  startedAt: number
  /** The session's tokens when the task began, so a lead given a new task starts its count at zero. */
  tokensAtStart?: number
  /** The user asked to be told when this task is done: replies about it also go to Discord. A retask starts without it. */
  tellWhenDone?: boolean
  /** Ms of finished plan holds this task ran through: not charged against its time budget. */
  heldMs?: number
  /** The run agreement task id this task works on; close_task done or failed marks it in the run. */
  runTask?: string
}

/** Minutes charged against a task's time budget: elapsed time less the plan holds it ran through (`holdSince`: a hold still standing). */
export function chargedMinutes(task: Pick<TaskRecord, 'startedAt' | 'heldMs'>, now: number, holdSince: number | null = null): number {
  const standing = holdSince === null ? 0 : Math.max(0, now - Math.max(holdSince, task.startedAt))
  return Math.max(0, now - task.startedAt - (task.heldMs ?? 0) - standing) / 60_000
}

/**
 * The soft budget stays at twice the estimate (checked 2026-11-24 against 27 finished tasks). Estimates are now sized by
 * the learned ratio, so a calibrated estimate is about what a task uses: of those 27 tasks, 15 went over 1x of it (half,
 * by construction, so 1x would pause half of all tasks), 3 over 1.5x and 1 over 2x (walk-forward, using only earlier
 * tasks: 8 of 22 over 1x, 3 of 22 over 1.5x). 2x pauses about 1 task in 25, the near-budget nudge at 80% (1.6x) about
 * 1 in 9. The fit check reserves what is left of the estimate, and only a lead already past its estimate reserves part
 * of its budget (half of what is left), so a loose budget costs plan room only while a task is overrunning.
 */
export const BUDGET_FACTOR = 2

export function budgetFor(estimate: Budget, factor = BUDGET_FACTOR): Budget {
  return { minutes: Math.ceil(estimate.minutes * factor), tokens: Math.ceil(estimate.tokens * factor) }
}

/** A session's transcript and its sub-agents' (<session>/subagents/*.jsonl beside it); none when there is no transcript. */
function sessionFiles(transcript: string | null): string[] {
  if (!transcript || !existsSync(transcript)) return []
  const files = [transcript]
  const sub = join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents')
  if (existsSync(sub)) for (const f of readdirSync(sub)) if (f.endsWith('.jsonl')) files.push(join(sub, f))
  return files
}

/**
 * Tokens a session has used, counted as new input (fresh plus newly cached) and output, the parts that cost.
 * Its sub-agents' transcripts (<session>/subagents/*.jsonl beside the main one) are included.
 */
export function tokensUsed(transcript: string | null): number {
  let n = 0
  for (const f of sessionFiles(transcript)) for (const u of turnUsage(f)) n += u.input + u.newToCache + u.output
  return n
}

/** Each file's advisor count, kept until its size or time changes: the usage text is rebuilt every few seconds. */
const advisorCache = new Map<string, { size: number; mtimeMs: number; n: number }>()

function advisorInFile(file: string): number {
  const { size, mtimeMs } = statSync(file)
  const hit = advisorCache.get(file)
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.n
  const n = advisorSum(transcriptLines(file))
  advisorCache.set(file, { size, mtimeMs, n })
  return n
}

/** The advisor's tokens for a session and its sub-agents: tokensUsed leaves them out, so no budget counts them. */
export function advisorTokens(transcript: string | null): number {
  return sessionFiles(transcript).reduce((n, f) => n + advisorInFile(f), 0)
}

/**
 * Tokens per model for a session and its sub-agents, e.g. { "claude-sonnet-5-5": 41000, "claude-haiku-5-5": 9000 }.
 * With `since` (ms), only lines stamped at or after it count: one task's share of a longer session.
 */
export function tokensByModel(transcript: string | null, since?: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const f of sessionFiles(transcript)) {
    const seen = new Set<string>()
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let e: { type?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Record<string, number> } }
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      if (since !== undefined && !(Date.parse(e.timestamp ?? '') >= since)) continue
      const m = e.message
      if (e.type !== 'assistant' || !m?.usage || !m.id || !m.model || seen.has(m.id)) continue
      seen.add(m.id)
      out[m.model] = (out[m.model] ?? 0) + (m.usage.input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0) + (m.usage.output_tokens ?? 0)
    }
  }
  return out
}

export interface LeadSnapshot {
  id: string
  name: string
  status: string
  task: TaskRecord | null
  tokens: number
  /** Last change of the lead's progress file, ms; null when it has none. */
  progressChanged: number | null
  /** Last change of the lead's transcript, ms; null before it has one. */
  transcriptChanged: number | null
}

export type Flag =
  | { kind: 'over-budget'; what: 'time' | 'tokens'; used: number; budget: number }
  | { kind: 'near-budget'; what: 'time' | 'tokens'; used: number; budget: number }
  | { kind: 'no-progress-note'; minutes: number }
  | { kind: 'silent'; minutes: number }

const HOUR = 60 * 60_000
/** At this share of its budget a lead is told to make sure its progress note says what is left. */
export const NEAR = 0.8

/** How long the progress note has gone unchanged, ms, counted from the later of the task start and the last change. */
export function progressAge(progressChanged: number | null, startedAt: number, now: number): number {
  return now - Math.max(startedAt, progressChanged ?? startedAt)
}

/** What a check-in finds wrong with one lead; empty when it looks on track. */
export function checkLead(s: LeadSnapshot, now: number, holdSince: number | null = null): Flag[] {
  const flags: Flag[] = []
  if (s.task) {
    const minutes = chargedMinutes(s.task, now, holdSince)
    if (minutes >= s.task.budget.minutes) flags.push({ kind: 'over-budget', what: 'time', used: Math.round(minutes), budget: s.task.budget.minutes })
    else if (minutes >= s.task.budget.minutes * NEAR) flags.push({ kind: 'near-budget', what: 'time', used: Math.round(minutes), budget: s.task.budget.minutes })
    if (s.tokens >= s.task.budget.tokens) flags.push({ kind: 'over-budget', what: 'tokens', used: s.tokens, budget: s.task.budget.tokens })
    else if (s.tokens >= s.task.budget.tokens * NEAR) flags.push({ kind: 'near-budget', what: 'tokens', used: s.tokens, budget: s.task.budget.tokens })
  }
  if (s.status === 'working') {
    if (s.task) {
      const age = progressAge(s.progressChanged, s.task.startedAt, now)
      if (age >= HOUR) flags.push({ kind: 'no-progress-note', minutes: Math.round(age / 60_000) })
    }
    if (s.transcriptChanged !== null && now - s.transcriptChanged >= HOUR) flags.push({ kind: 'silent', minutes: Math.round((now - s.transcriptChanged) / 60_000) })
  }
  return flags
}

export function describeFlags(name: string, id: string, flags: Flag[]): string {
  const parts = flags.map((f) =>
    f.kind === 'near-budget'
      ? `at ${Math.round((f.used / f.budget) * 100)}% of its ${f.what} budget (${f.used} of ${f.budget}${f.what === 'time' ? ' minutes' : ' tokens'})`
      : f.kind === 'over-budget'
      ? `over its ${f.what} budget (${f.used} of ${f.budget}${f.what === 'time' ? ' minutes' : ' tokens'})`
      : f.kind === 'no-progress-note'
        ? `no progress note for ${f.minutes} minutes`
        : `no activity for ${f.minutes} minutes`
  )
  return `Check-in: ${name} (${id}) is ${parts.join('; ')}. Read its progress file against its goal and decide: carry on, extend, narrow, or stop.`
}

/** The message typed into a lead nearing its budget: no stop, but the progress note must say what is left. */
export function nearMessage(f: Extract<Flag, { kind: 'near-budget' }>): string {
  return `[Jarvis budget] You have used ${f.used} of your ${f.budget}${f.what === 'time' ? '-minute' : '-token'} budget. Carry on, but bring docs/progress.md up to date now with what is done, what is left and your estimate for the rest, so the Director can decide before you run out.`
}

/** The message typed into a lead that has run over its budget. */
export function pauseMessage(f: Extract<Flag, { kind: 'over-budget' }>): string {
  return `[Jarvis budget] You have used ${f.used} of your ${f.budget}${f.what === 'time' ? '-minute' : '-token'} budget. Finish the step you are on, then pause: update docs/progress.md with where you are, what is left and your estimate for it, and end your turn. The Director will extend, narrow or stop the task.`
}

export function mtime(file: string): number | null {
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

/** Append-only JSON-lines log. */
export function record(file: string, entry: Record<string, unknown>): void {
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
}

/** Past tasks' estimates against what they used, for the Director to calibrate on (newest last). */
export function estimateHistory(file: string, last = 10): string {
  if (!existsSync(file)) return describeHistory([])
  return describeHistory(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.kind === 'task-end'), last)
}

/** The last `last` finished-task events as lines of estimate against use. */
export function describeHistory(done: Record<string, unknown>[], last = 10): string {
  if (!done.length) return 'No finished tasks yet.'
  return done
    .slice(-last)
    .map((e) => {
      const est = e.estimate as Budget
      const used = e.used as Budget
      return `${e.lead}: estimated ${est.minutes} min / ${est.tokens} tokens, used ${used.minutes} min / ${used.tokens} tokens (${e.outcome})`
    })
    .join('\n')
}
