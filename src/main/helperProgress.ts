// Whether a helper (sub-agent) is making progress, read from its transcript: tool calls and bytes added since the
// last look, a loop (the same tool call three times in a row) and a stall (nothing added for 5 minutes). A heartbeat
// cannot see either: the helper is alive. Only the bytes appended since the last look are read.
import { closeSync, openSync, readSync, statSync } from 'node:fs'

/** The same call this many times in a row is a loop. */
export const LOOP_RUN = 3
/** No new tool call and no new bytes for this long is a stall. */
export const STALL_MS = 5 * 60_000

export interface ProgressLook {
  /** Tool calls added since the last look. */
  calls: number
  /** Transcript bytes added since the last look. */
  bytes: number
  /** The tool of a loop run that has just reached LOOP_RUN; once per run. */
  loop: string | null
  /** Minutes without growth, once per stall. */
  stalledMin: number | null
}

interface Seen {
  /** End of the last whole line read. */
  offset: number
  /** File size at the last look. */
  size: number
  run: { sig: string; tool: string; count: number; told: boolean }
  grewAt: number
  stallTold: boolean
}

/** Tool calls in one transcript line: [name, input as text]. */
function toolCalls(line: string): [string, string][] {
  try {
    const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content
    if (!Array.isArray(content)) return []
    return content.flatMap((c: { type?: string; name?: string; input?: unknown }) =>
      c && c.type === 'tool_use' && typeof c.name === 'string' ? [[c.name, JSON.stringify(c.input ?? null)] as [string, string]] : []
    )
  } catch {
    return []
  }
}

export interface HelperNudge {
  id: string
  task: string
  kind: 'subagent-loop' | 'subagent-stalled'
  /** What to tell the owning lead. */
  text: string
}

const DECIDE = 'Check on it: let it carry on, give it a nudge, or stop it, and note what you decided in docs/progress.md.'

/** One look at a lead's helpers: what to tell the lead. Finished helpers are dropped from the book. */
export function helperNudges(
  progress: ReturnType<typeof helperProgress>,
  lead: string,
  helpers: { id: string; task: string; file: string; finished: boolean }[],
  now = Date.now()
): HelperNudge[] {
  const out: HelperNudge[] = []
  for (const h of helpers) {
    const key = `${lead}/${h.id}`
    if (h.finished) {
      progress.forget(key)
      continue
    }
    let p: ProgressLook
    try {
      p = progress.look(key, h.file, now)
    } catch {
      continue // unreadable: look again later
    }
    if (p.loop) {
      out.push({ id: h.id, task: h.task, kind: 'subagent-loop', text: `[Jarvis check-in] Your sub-agent "${h.task}" has made the same ${p.loop} call ${LOOP_RUN} times in a row and may be looping. ${DECIDE}` })
    }
    if (p.stalledMin !== null) {
      out.push({ id: h.id, task: h.task, kind: 'subagent-stalled', text: `[Jarvis check-in] Your sub-agent "${h.task}" has added nothing to its transcript for ${p.stalledMin} minutes and has not finished. ${DECIDE}` })
    }
  }
  return out
}

export function helperProgress(): {
  look(key: string, file: string, now?: number): ProgressLook
  forget(key: string): void
  /** Drops every entry of one lead (keys are `<lead>/<helper>`). */
  forgetLead(lead: string): void
} {
  const seen = new Map<string, Seen>()
  return {
    look: (key, file, now = Date.now()) => {
      let s = seen.get(key)
      if (!s) {
        s = { offset: 0, size: 0, run: { sig: '', tool: '', count: 0, told: false }, grewAt: now, stallTold: false }
        seen.set(key, s)
      }
      const size = statSync(file).size
      // A file that shrank was rewritten: read it from the start.
      if (size < s.offset) {
        s.offset = 0
        s.size = 0
      }
      const bytes = size - s.size
      s.size = size
      let calls = 0
      let loop: string | null = null
      if (size > s.offset) {
        const buf = Buffer.alloc(size - s.offset)
        const fd = openSync(file, 'r')
        let n = 0
        try {
          n = readSync(fd, buf, 0, buf.length, s.offset)
        } finally {
          closeSync(fd)
        }
        // Whole lines only: a last line still being written is read next time.
        const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1
        s.offset += end
        for (const l of buf.toString('utf8', 0, end).split('\n')) {
          if (!l.trim()) continue
          for (const [tool, input] of toolCalls(l)) {
            calls++
            const sig = `${tool}\n${input}`
            if (sig === s.run.sig) s.run.count++
            else s.run = { sig, tool, count: 1, told: false }
            if (s.run.count >= LOOP_RUN && !s.run.told) {
              s.run.told = true
              loop = tool
            }
          }
        }
      }
      let stalledMin: number | null = null
      if (calls > 0 || bytes > 0) {
        s.grewAt = now
        s.stallTold = false
      } else if (!s.stallTold && now - s.grewAt >= STALL_MS) {
        s.stallTold = true
        stalledMin = Math.round((now - s.grewAt) / 60_000)
      }
      return { calls, bytes, loop, stalledMin }
    },
    forget: (key) => {
      seen.delete(key)
    },
    forgetLead: (lead) => {
      for (const key of [...seen.keys()]) if (key.startsWith(`${lead}/`)) seen.delete(key)
    }
  }
}
