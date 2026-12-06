// The 15-minute sweep (2026-11-24): pure code, no model call. It wakes the Director only for a lead that is stuck or
// drifting: nothing moved for two sweeps, tokens burning with a stale progress note, or a periodic look at the note.
import { progressAge } from './checkin.ts'
import { INVISIBLE } from './waiting.ts'

const INVISIBLE_G = new RegExp(INVISIBLE.source, 'gu')

export type SweepSnap = { transcriptChanged: number | null; tokens: number | null; progressChanged: number | null }
export type HelperState = { taskId: string; quietSent: string[]; countSent: boolean; depthSent: boolean }
export type SweepState = { taskId: string; last: SweepSnap | null; movedAt: number; stalledSent: boolean; burnSentFor: number | 'none' | null; judgedAt: number; helpers?: HelperState }
export type HelperFinding =
  | { kind: 'helpers-quiet'; helpers: { task: string; minutes: number }[] }
  | { kind: 'helpers-runaway'; what: 'count'; count: number; limit: number }
  | { kind: 'helpers-runaway'; what: 'depth'; depth: number; limit: number }
export type SweepFinding = { kind: 'stalled'; minutes: number } | { kind: 'burning'; minutes: number; tokens: number } | { kind: 'judge' } | HelperFinding
/** The parts of a sub-agent the sweep reads (a SubAgent from leadinfo fits). */
export type HelperSnap = { id: string; task: string; status: 'working' | 'done' | 'quiet'; startedAt: string | null; changedAt: number; depth: number | null }

/** Defaults; the profile's subAgentLimits override them at each sweep. */
export const HELPER_LIMITS = { maxAtOnce: 6, maxDepth: 1 }
/** The defaults with the profile's overrides on top; a value that is not a number is ignored. */
export function helperLimits(over?: { maxAtOnce?: number; maxDepth?: number }): { maxAtOnce: number; maxDepth: number } {
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  return { maxAtOnce: num(over?.maxAtOnce, HELPER_LIMITS.maxAtOnce), maxDepth: num(over?.maxDepth, HELPER_LIMITS.maxDepth) }
}

export const SWEEP_EVERY = 15 * 60_000
/** Timer jitter allowed when comparing a gap with a whole number of sweeps. */
const TOLERANCE = 60_000
const BURN_STALE = 30 * 60_000
const JUDGE_EVERY = 45 * 60_000

/** Unknown (null) is not "no movement". */
function moved(last: SweepSnap, now: SweepSnap): boolean {
  const differs = (a: number | null, b: number | null) => a === null || b === null || a !== b
  return differs(last.transcriptChanged, now.transcriptChanged) || differs(last.tokens, now.tokens) || differs(last.progressChanged, now.progressChanged)
}

export function sweepLead(prev: SweepState | undefined, task: { taskId: string; startedAt: number }, snap: SweepSnap, now: number): { state: SweepState; findings: SweepFinding[] } {
  const findings: SweepFinding[] = []
  const fresh = !prev || prev.taskId !== task.taskId
  const state: SweepState = fresh
    ? { taskId: task.taskId, last: snap, movedAt: now, stalledSent: false, burnSentFor: null, judgedAt: task.startedAt }
    : { ...prev, last: snap }
  if (!fresh && prev.last) {
    const last = prev.last
    if (moved(last, snap)) {
      state.movedAt = now
      state.stalledSent = false
    } else if (!state.stalledSent && now - state.movedAt >= 2 * SWEEP_EVERY - TOLERANCE) {
      findings.push({ kind: 'stalled', minutes: Math.round((now - state.movedAt) / 60_000) })
      state.stalledSent = true
    }
    const age = progressAge(snap.progressChanged, task.startedAt, now)
    const key = snap.progressChanged ?? 'none'
    if (snap.tokens !== null && last.tokens !== null && snap.tokens > last.tokens && age >= BURN_STALE && state.burnSentFor !== key) {
      findings.push({ kind: 'burning', minutes: Math.round(age / 60_000), tokens: snap.tokens - last.tokens })
      state.burnSentFor = key
    }
  }
  if (now - state.judgedAt >= JUDGE_EVERY - TOLERANCE) {
    findings.push({ kind: 'judge' })
    state.judgedAt = now
  }
  return { state, findings }
}

/**
 * A lead's sub-agents that are not finished and started with this task: quiet ones (nothing written for two sweeps)
 * and runaway ones (too many at once, or nested too deep). Each is reported once per task. An unknown depth is never runaway.
 */
export function sweepHelpers(prev: HelperState | undefined, helpers: HelperSnap[], task: { taskId: string; startedAt: number }, limits: { maxAtOnce: number; maxDepth: number }, now: number): { state: HelperState; findings: HelperFinding[] } {
  const state: HelperState = prev && prev.taskId === task.taskId ? { ...prev, quietSent: [...prev.quietSent] } : { taskId: task.taskId, quietSent: [], countSent: false, depthSent: false }
  const findings: HelperFinding[] = []
  const live = helpers.filter((h) => {
    if (h.status === 'done') return false
    const at = h.startedAt ? Date.parse(h.startedAt) : NaN
    return Number.isNaN(at) ? h.changedAt >= task.startedAt : at >= task.startedAt
  })
  const quiet = live.filter((h) => now - h.changedAt >= 2 * SWEEP_EVERY - TOLERANCE && !state.quietSent.includes(h.id))
  if (quiet.length) {
    findings.push({ kind: 'helpers-quiet', helpers: quiet.map((h) => ({ task: h.task, minutes: Math.round((now - h.changedAt) / 60_000) })) })
    state.quietSent.push(...quiet.map((h) => h.id))
  }
  // Aborted helpers never get `finished`, so only those that wrote within the last sweep are counted as running.
  const running = live.filter((h) => now - h.changedAt < SWEEP_EVERY)
  if (running.length > limits.maxAtOnce && !state.countSent) {
    findings.push({ kind: 'helpers-runaway', what: 'count', count: running.length, limit: limits.maxAtOnce })
    state.countSent = true
  }
  const deepest = running.reduce((d, h) => (h.depth !== null && h.depth > d ? h.depth : d), 0)
  if (deepest > limits.maxDepth && !state.depthSent) {
    findings.push({ kind: 'helpers-runaway', what: 'depth', depth: deepest, limit: limits.maxDepth })
    state.depthSent = true
  }
  return { state, findings }
}

/** A sub-agent's description is the lead's words: data, kept to one line and 80 characters, its double quotes made single. */
// eslint-disable-next-line no-control-regex
const quoteTask = (t: string): string => t.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(INVISIBLE_G, ' ').replace(/\s+/g, ' ').trim().replace(/"/g, "'").slice(0, 80)

/** `state` is the lead's label from leadState(), shown after its id when given. */
export function describeSweep(name: string, id: string, goal: string, findings: SweepFinding[], state?: string): string | null {
  if (!findings.length) return null
  const parts = findings.map((f) =>
    f.kind === 'stalled'
      ? `has shown no movement (transcript, tokens, progress note) for ${f.minutes} minutes`
      : f.kind === 'burning'
        ? `has used ${f.tokens} tokens since the last sweep with no change to its progress note for ${f.minutes} minutes`
        : f.kind === 'helpers-quiet'
          ? `its sub-agent${f.helpers.length > 1 ? 's' : ''} ${f.helpers.map((h) => `"${quoteTask(h.task)}" (${h.minutes} min)`).join(', ')} ${f.helpers.length > 1 ? 'have' : 'has'} written nothing for two sweeps`
          : f.kind === 'helpers-runaway'
            ? f.what === 'count'
              ? `has ${f.count} sub-agents running at once (limit ${f.limit})`
              : `has a sub-agent started by another sub-agent (depth ${f.depth}, limit ${f.limit})`
            : 'is due a look'
  )
  const g = goal.replace(/\s*\n\s*/g, ' ').slice(0, 200)
  const helperTail = ' You may tell the lead to check, stop or replace the sub-agent(s) concerned.'
  const isHelper = (f: SweepFinding) => f.kind === 'helpers-quiet' || f.kind === 'helpers-runaway'
  const hasHelper = findings.some(isHelper)
  const hasLead = findings.some((f) => f.kind === 'stalled' || f.kind === 'burning')
  const hasJudge = findings.some((f) => f.kind === 'judge')
  const leadTail = ` Read its progress file and last reply against its goal ("${g}") and decide: nudge it, restart it once if it has exited, extend up to double its budget, narrow within what the user asked, or ask_user.`
  const judgeTail = ` Read its progress note against its goal ("${g}"): if it is drifting or stuck, nudge or narrow it; if it is on track, reply only "ok".`
  const tail = (hasLead ? leadTail : hasJudge ? judgeTail : '') + (hasHelper ? helperTail : '')
  const now = state ? ` [now: ${state}]` : ''
  return `Sweep: ${name} (${id})${now} ${parts.join('; ')}.${tail}`
}
