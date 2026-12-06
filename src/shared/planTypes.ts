// Types for the plan-limit safeguard, shared by the main process and the screen.

export interface ShutRow {
  id: string
  name: string
  verdict: 'yes' | 'no' | 'n/a'
  reasons: string[]
}

/** Whether the PC can be shut down now without losing work. */
export interface ShutReading {
  safe: boolean
  rows: ShutRow[]
  summary: string
  at: number
}

/** One window's reserve line for Settings: the set value (null: not set), the line in force, where winding down starts, and whether its ratio is learned. */
export interface ReserveRow {
  set: number | null
  line: number
  soft: number
  learned: boolean
  /** The wind-down point the user set (null: not set, so winding down starts at the line). */
  windSet: number | null
}
export interface ReserveView {
  five: ReserveRow
  week: ReserveRow
}

export interface PlanView {
  held: boolean
  by: 'reserve' | 'user' | null
  hard: boolean
  reason: string | null
  /** The limit's reset has been seen while the hold stands. */
  resetTold: boolean
  since: number | null
  five: { pct: number | null; soft: number; hard: number; line?: number }
  week: { pct: number | null; soft: number; hard: number; line?: number }
  /** Why a reading cannot be trusted (none, stale), or null. */
  readingNote: string | null
  shut: ShutReading
  queuedHeld: number
}
