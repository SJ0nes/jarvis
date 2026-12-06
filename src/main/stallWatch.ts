// Noticing that work has stalled: something is expected to move and nothing has worked for five minutes.
// Pure: core supplies the facts and sends the ping.

export const STALL_MS = 300_000

export type StallSession = {
  /** False for the Director and the front voice. */
  lead: boolean
  status: string
  turnEnded?: boolean
  /** Helpers or shells still running. */
  background?: number
  /** A retask is waiting for its /compact. */
  compacting: boolean
  /** A lead's task that is open and not paused. */
  openTask: boolean
}
export type StallFacts = { sessions: StallSession[]; queued: number }
export type StallState = { since: number | null; fired: boolean }

/** Queued starts that are due now: one set for later, or held by a stop, is not expected to move yet. */
export const dueCount = (queue: { startAt: number; held?: boolean }[], now: number): number => queue.filter((q) => q.startAt <= now && !q.held).length

const inTurn = (s: StallSession): boolean => s.status === 'working' && s.turnEnded !== true
const busy = (s: StallSession): boolean => (s.background ?? 0) > 0 || s.compacting

/**
 * One look. `since` is when the current quiet stretch began. A Director or front voice turn restarts that clock but
 * does not re-arm a fired ping: Jarvis's own keep-warm turns would ping the same stall again and again.
 */
export function stepStall(state: StallState, facts: StallFacts, now: number): { state: StallState; fire: boolean } {
  if (facts.sessions.some((s) => busy(s) || (s.lead && inTurn(s)))) return { state: { since: null, fired: false }, fire: false }
  if (facts.sessions.some(inTurn)) return { state: { since: null, fired: state.fired }, fire: false }
  const expected = facts.queued > 0 || facts.sessions.some((s) => s.openTask)
  if (!expected) return { state: { since: null, fired: state.fired }, fire: false }
  const since = state.since ?? now
  const fire = !state.fired && now - since >= STALL_MS
  return { state: { since, fired: state.fired || fire }, fire }
}
