// What the main screen says about the resource hold. Readings are the real ones: an unreadable value reads "n/a" with
// the note, and readings that are no longer current are left out.
import type { ResourceState } from '../../shared/types.ts'

/** '' when there is nothing to say. `current` is false once the readings have not been renewed for a while. */
export function holdLine(r: ResourceState | null | undefined, current: boolean): string {
  if (!r) return ''
  const na = [r.freeGb === null ? 'free memory n/a' : '', r.cpuPercent === null ? 'CPU n/a' : ''].filter(Boolean)
  if (!r.held) return na.length ? `Resource watch: ${na.join(', ')} (${r.note})` : ''
  // The reason carries figures from when it was written, so only its cause is taken; the figures shown are the readings.
  const why = [r.reason.includes('GB free') ? 'low on memory' : '', r.reason.includes('CPU') ? 'busy' : ''].filter(Boolean).join(' and ')
  const head = `Holding new lead starts and heavy runs: the PC is ${why || 'short of resources'}.`
  if (!current) return head
  const free = r.freeGb === null ? 'free memory n/a' : `${r.freeGb} GB memory free`
  const cpu = r.cpuPercent === null ? 'CPU n/a' : `CPU ${r.cpuPercent}%`
  return `${head} ${free}, ${cpu}${na.length ? ` (${r.note})` : ''}`
}
