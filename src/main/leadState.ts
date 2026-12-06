// One honest label for what a lead is doing, from facts Jarvis already holds. Pure.

export type LeadFacts = {
  status: string
  /** True while the lead's first prompt has not gone in yet. */
  starting?: boolean
  hasTask: boolean
  paused?: boolean
  guard: 'pending' | 'reported' | null
  /** The id of the inbox item (such as q3) the lead waits on, if one is open. */
  openQuestion?: string | null
  background?: number
  exited?: boolean
}

/** Precedence: exited, paused, starting, working (with or without background tasks, noting refused actions), guard, inbox question, needs, then idle or done by whether a task is open. */
export function leadState(r: LeadFacts): string {
  if (r.exited) return 'exited'
  if (r.paused) return 'paused (over budget)'
  if (r.starting) return 'starting'
  // A refused lead carries on its turn: it is waiting on the guard only once it stops working.
  if (r.status === 'working') {
    const n = r.background ?? 0
    const base = n > 0 ? `turn ended, ${n} background task${n === 1 ? '' : 's'} still running` : 'working'
    return r.guard ? `${base}, with refused actions waiting for approval` : base
  }
  if (r.guard) return 'waiting on the guard'
  if (r.openQuestion) return `waiting on the user (inbox item ${r.openQuestion})`
  if (r.status === 'needs') return 'waiting on a question'
  if (r.status === 'done' || r.status === 'idle') return r.hasTask ? 'idle, turn ended (task still open)' : 'finished (no open task)'
  return r.status
}
