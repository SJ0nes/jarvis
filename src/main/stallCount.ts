// A lead that makes no progress for a long stretch reaches the Director once; after repeated retasks it is told to stop it.
// Magentic orchestration defaults: max_stall_count 3 (looks without progress), max_reset_count 2 (retasks that did not clear it).
import { statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { subAgents } from './leadinfo.ts'

export const STALL_LOOK_MS = 5 * 60_000
export const STALL_LIMIT = 3
export const RESET_LIMIT = 2

export type StallCount = {
  /** Total transcript bytes at the last look; null before the first. */
  last: number | null
  /** Looks in a row with no growth. */
  count: number
  /** A stalled event has been raised for this lead. */
  raised: boolean
  /** Retasks since the first stalled event. */
  retasks: number
}

export type StallLook = { progress: number; waitingOnUser: boolean; retasked: boolean }

export const newStallCount = (): StallCount => ({ last: null, count: 0, raised: false, retasks: 0 })

/** One look: the new state, whether to raise `stalled`, and whether that event says to stop the lead. */
export function stepStallCount(s: StallCount, look: StallLook): { state: StallCount; stalled: boolean; stop: boolean } {
  let { count, raised, retasks } = s
  if (look.retasked) {
    if (raised) retasks++
    // The new goal gets its own stretch.
    count = 0
  } else if (s.last !== null && look.progress > s.last) count = 0
  else if (s.last !== null && !look.waitingOnUser) count++
  let stalled = false
  if (count >= STALL_LIMIT) {
    stalled = true
    raised = true
    count = 0
  }
  return { state: { last: look.progress, count, raised, retasks }, stalled, stop: stalled && retasks >= RESET_LIMIT }
}

/** Bytes of the lead's transcript plus its helpers'; null when there is no transcript to read. */
export function progressBytes(transcript: string | null, now = Date.now()): number | null {
  if (!transcript) return null
  let total: number
  try {
    total = statSync(transcript).size
  } catch {
    return null
  }
  const dir = join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents')
  try {
    for (const h of subAgents(transcript, now)) {
      try {
        total += statSync(join(dir, `agent-${h.id}.jsonl`)).size
      } catch {
        /* a helper that vanished adds nothing */
      }
    }
  } catch {
    /* the lead's own size stands */
  }
  return total
}

/** The Director has been told a lead is not moving: its task then, and its progressBytes. */
export type QuietTold = { taskId: string; bytes: number }

/** Whether that telling still stands: the same task and nothing written since. It lapses by itself. */
export function quietHolds(told: QuietTold | undefined, taskId: string | undefined, bytes: number | null): boolean {
  return !!told && told.taskId === taskId && told.bytes === bytes
}

export function stallLine(name: string, id: string, stop: boolean): string {
  const base = `${name} (${id}) has made no progress for ${Math.round((STALL_LIMIT * STALL_LOOK_MS) / 60_000)} min: nothing has been written to its transcript or its helpers', and it is not waiting on a question or an approval.`
  return stop
    ? `${base} It has been retasked ${RESET_LIMIT} or more times since it first stalled. Stop it with stop_lead and tell the user.`
    : `${base} Check with read_lead, then retask it or ask the user.`
}
