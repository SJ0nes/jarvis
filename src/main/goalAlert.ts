// Why a goal queued for a lead has still not been typed, read from the lead's transcript. Pure: core says when.
import { clean as cleanLeadText } from './idleWhy.ts'

export const ALERT_MS = 3 * 60_000

/** A Stop hook that took this long before is worth naming as what holds a turn open. */
const SLOW_HOOK_MS = 30_000
/** How many of the latest Stop hook summaries count as recent. */
const RECENT_SUMMARIES = 5

type Rec = {
  type?: unknown
  subtype?: unknown
  isSidechain?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  isApiErrorMessage?: unknown
  timestamp?: unknown
  compactMetadata?: { trigger?: unknown }
  hookInfos?: unknown
  message?: { content?: unknown; stop_reason?: unknown }
}

/** What a user record does to the turn: a prompt or tool result runs it, an Esc ends it, the rest says nothing. */
function userRecord(r: Rec): 'runs' | 'ends' | null {
  if (r.isMeta === true || r.isCompactSummary === true) return null
  const c = r.message?.content
  const parts = (Array.isArray(c) ? c : [{ type: 'text', text: c }]) as ({ type?: unknown; text?: unknown } | null)[]
  if (parts.some((p) => p?.type === 'tool_result')) return 'runs'
  const text = String(parts.find((p) => p?.type === 'text')?.text ?? '')
  if (text.startsWith('[Request interrupted by user')) return 'ends'
  // A slash command and its output start no turn.
  return !text || /^<(?:local-)?command-/.test(text) ? null : 'runs'
}

export function whyUnsent(lines: string[], queuedAt: number, via: 'start' | 'retask'): string {
  let read = false
  let compacted = false
  let turn: 'closed' | 'running' | 'held' = 'closed'
  const summaries: unknown[] = []
  for (const line of lines) {
    let r: Rec | null
    try {
      r = JSON.parse(line) as Rec | null
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.isSidechain === true) continue
    read = true
    if (r.type === 'system') {
      if (r.subtype === 'compact_boundary') compacted ||= r.compactMetadata?.trigger === 'manual' && Date.parse(String(r.timestamp)) >= queuedAt
      else if (r.subtype === 'turn_duration' || r.subtype === 'stop_hook_summary') turn = 'closed'
      if (r.subtype === 'stop_hook_summary') summaries.push(r.hookInfos)
    } else if (r.type === 'assistant') {
      turn = r.isApiErrorMessage === true ? 'closed' : r.message?.stop_reason === 'end_turn' ? 'held' : 'running'
    } else if (r.type === 'user') {
      const does = userRecord(r)
      if (does) turn = does === 'runs' ? 'running' : 'closed'
    }
  }
  if (!read) return 'n/a (NO-TRANSCRIPT): the reason cannot be read'
  if (via === 'retask' && compacted) return 'it has compacted, but the goal has not been typed'
  if (turn === 'running') return 'it is still working on its previous turn'
  if (turn === 'held') {
    const slow = summaries
      .slice(-RECENT_SUMMARIES)
      .flatMap((infos) => (Array.isArray(infos) ? (infos as ({ command?: unknown; durationMs?: unknown } | null)[]) : []))
      .flatMap((h) => (typeof h?.command === 'string' && typeof h.durationMs === 'number' && h.durationMs >= SLOW_HOOK_MS ? [{ command: h.command, ms: h.durationMs }] : []))
      .sort((a, b) => b.ms - a.ms)[0]
    // The command is the project's own text: data.
    return slow
      ? `its turn is still held open, probably by a Stop hook still running: "${cleanLeadText(slow.command, 120)}" (the slowest recent one, ${Math.round(slow.ms / 1000)} s)`
      : 'its turn has ended but is not closed yet; no slow Stop hook can be named'
  }
  return via === 'retask' ? 'compaction has not finished' : 'n/a (NOT-READ): the transcript does not say why'
}
