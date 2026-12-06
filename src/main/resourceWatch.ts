// The resource hold: while the PC is short of free memory or its CPU stays busy, core starts no new lead and new heavy
// runs wait. The step is pure: core supplies the reading and the time, and acts. The reader below takes the readings.
import { cpus, freemem } from 'node:os'
import type { ResourceState } from '../shared/types.ts'

export const SAMPLE_MS = 2000
export const RECOVER_MS = 30_000
export const FREE_MARGIN_GB = 2
export const CPU_MARGIN = 15
/** A longer pause between samples (the PC slept) does not count as continuous load. */
const GAP_MS = 10_000
const GB = 1024 ** 3

export interface Limits { minFreeGb: number; maxCpuPercent: number; cpuSeconds: number }
export const DEFAULT_LIMITS: Limits = { minFreeGb: 4, maxCpuPercent: 90, cpuSeconds: 60 }

/** The profile's `resourceHold`: null when turned off; a bad value falls back to its default. */
export function limitsFrom(raw: unknown): Limits | null {
  if (raw === false) return null
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const num = (key: keyof Limits, ok: (n: number) => boolean): number => {
    const v = o[key]
    return typeof v === 'number' && Number.isFinite(v) && ok(v) ? v : DEFAULT_LIMITS[key]
  }
  return {
    minFreeGb: num('minFreeGb', (n) => n > 0),
    // At or under the margin the hold could never lift.
    maxCpuPercent: num('maxCpuPercent', (n) => n > CPU_MARGIN && n <= 100),
    cpuSeconds: num('cpuSeconds', (n) => n > 0)
  }
}

/** A value that cannot be read is null, and `note` says why. */
export interface Reading { freeGb: number | null; cpuPercent: number | null; note: string }

export interface HoldState {
  held: boolean
  /** Why it is held; '' when it is not. */
  reason: string
  /** What recovery must clear with margin: what caused the hold, and what would have started one during it. */
  memory: boolean
  cpu: boolean
  lowSamples: number
  cpuSince: number | null
  clearSince: number | null
  at: number | null
}
export const NOT_HELD: HoldState = { held: false, reason: '', memory: false, cpu: false, lowSamples: 0, cpuSince: null, clearSince: null, at: null }
export type HoldAction = { kind: 'hold' } | { kind: 'recover' }

// Rounded down, so a reading under the line never reads as the line.
const oneDecimal = (n: number): number => Math.floor(n * 10) / 10

export function stepResources(state: HoldState, r: Reading, limits: Limits, now: number): { state: HoldState; actions: HoldAction[] } {
  const paused = state.at !== null && now - state.at > GAP_MS
  const lowSamples = r.freeGb !== null && r.freeGb < limits.minFreeGb ? (paused ? 0 : state.lowSamples) + 1 : 0
  const cpuSince = r.cpuPercent !== null && r.cpuPercent > limits.maxCpuPercent ? ((paused ? null : state.cpuSince) ?? now) : null
  const lowHolds = lowSamples >= 2
  const busyHolds = cpuSince !== null && now - cpuSince >= limits.cpuSeconds * 1000
  const why = [
    lowHolds ? `${oneDecimal(r.freeGb!)} GB free, below the ${limits.minFreeGb} GB line` : '',
    busyHolds ? `CPU ${Math.round(r.cpuPercent!)}%, above ${limits.maxCpuPercent}% for ${limits.cpuSeconds} s` : ''
  ].filter(Boolean).join('; ')
  const next: HoldState = { ...state, lowSamples, cpuSince, at: now }
  if (!state.held) {
    return why ? { state: { ...next, held: true, reason: why, memory: lowHolds, cpu: busyHolds, clearSince: null }, actions: [{ kind: 'hold' }] } : { state: next, actions: [] }
  }
  next.memory = state.memory || lowHolds
  next.cpu = state.cpu || busyHolds
  // An unreadable value cannot keep the hold: it never counts against the PC.
  const clear =
    (!next.memory || r.freeGb === null || r.freeGb >= limits.minFreeGb + FREE_MARGIN_GB) &&
    (!next.cpu || r.cpuPercent === null || r.cpuPercent < limits.maxCpuPercent - CPU_MARGIN)
  const clearSince = clear ? ((paused ? null : state.clearSince) ?? now) : null
  if (clearSince !== null && now - clearSince >= RECOVER_MS) return { state: { ...NOT_HELD, at: now }, actions: [{ kind: 'recover' }] }
  return { state: { ...next, reason: why || state.reason, clearSince }, actions: [] }
}

/** What the screen is given. */
export function viewOf(state: HoldState, r: Reading): ResourceState {
  return {
    held: state.held,
    reason: state.reason,
    freeGb: r.freeGb === null ? null : oneDecimal(r.freeGb),
    cpuPercent: r.cpuPercent === null ? null : Math.round(r.cpuPercent),
    note: r.note
  }
}

/** The one line the Director is told when a hold begins. */
export function holdLine(state: HoldState, r: Reading): string {
  const v = viewOf(state, r)
  const na = `n/a (${v.note})`
  return `Resource hold: the PC is short of resources (${state.reason}). Now: free memory ${v.freeGb === null ? na : `${v.freeGb} GB`}, CPU ${v.cpuPercent === null ? na : `${v.cpuPercent}%`}. Until it recovers no new lead starts and new heavy runs wait; running leads carry on.`
}

export interface OsSource {
  freemem: () => number
  cpus: () => { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]
}

/** Free physical memory, and CPU load from the CPUs' times since the sample before. */
export function createResourceReader(os: OsSource = { freemem, cpus }): () => Reading {
  let last: { idle: number; total: number } | null = null
  return () => {
    const notes: string[] = []
    let freeGb: number | null = null
    try {
      const bytes = os.freemem()
      if (Number.isFinite(bytes) && bytes >= 0) freeGb = bytes / GB
      else notes.push('free memory could not be read')
    } catch {
      notes.push('free memory could not be read')
    }
    let cpuPercent: number | null = null
    try {
      let idle = 0
      let total = 0
      for (const { times: t } of os.cpus()) {
        idle += t.idle
        total += t.user + t.nice + t.sys + t.idle + t.irq
      }
      const before = last
      last = total > 0 ? { idle, total } : null
      if (!last) notes.push('CPU times could not be read')
      else if (!before) notes.push('CPU load needs a second sample')
      else if (total <= before.total) notes.push('CPU times did not move since the last sample')
      else cpuPercent = Math.min(100, Math.max(0, 100 * (1 - (idle - before.idle) / (total - before.total))))
    } catch {
      last = null
      notes.push('CPU times could not be read')
    }
    return { freeGb, cpuPercent, note: notes.join('; ') }
  }
}
