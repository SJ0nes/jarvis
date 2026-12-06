// What a lead is doing, read from its Claude Code transcript (no tokens): the sub-agents it has started, and its
// recent tool calls. Sub-agents live beside the main transcript in <session>/subagents/agent-<id>.jsonl, each with
// a .meta.json (description, model, finished) that Claude Code writes.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export interface SubAgent {
  id: string
  /** The short task description the lead gave it. */
  task: string
  type: string
  model: string
  status: 'working' | 'done' | 'quiet'
  /** New input, newly cached and output tokens (the parts that cost). */
  tokens: number
  startedAt: string | null
  /** Last write to its transcript, ms. */
  changedAt: number
  /** How deep it sits: 1 = started by the lead, 2 = started by a sub-agent. null when its meta file does not say. */
  depth: number | null
}

export interface Activity {
  at: string
  /** Tool name and its main argument, e.g. "Bash: npm test" or "Agent: Review the diff". */
  text: string
}

export interface Line {
  type?: string
  uuid?: string
  isMeta?: boolean
  timestamp?: string
  message?: { id?: string; model?: string; usage?: Record<string, number>; content?: unknown }
}

export function transcriptLines(file: string): Line[] {
  if (!existsSync(file)) return []
  const out: Line[] = []
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue
    try {
      out.push(JSON.parse(l) as Line)
    } catch {
      /* a line being written */
    }
  }
  return out
}

/** Tokens and the model most used, from one transcript's assistant messages (each message counted once). */
function usageOf(entries: Line[]): { tokens: number; model: string } {
  const seen = new Set<string>()
  const byModel: Record<string, number> = {}
  let tokens = 0
  for (const e of entries) {
    const m = e.message
    if (e.type !== 'assistant' || !m?.usage || !m.id || seen.has(m.id)) continue
    seen.add(m.id)
    const n = (m.usage.input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0) + (m.usage.output_tokens ?? 0)
    tokens += n
    if (m.model) byModel[m.model] = (byModel[m.model] ?? 0) + n
  }
  const model = Object.entries(byModel).sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  return { tokens, model }
}

/** A readable model name: "claude-sonnet-5-5" reads "sonnet". */
export const shortModel = (m: string): string => /(fable|opus|sonnet|haiku)/i.exec(m)?.[1]?.toLowerCase() ?? (m || 'n/a')

interface HelperMeta { description?: string; agentType?: string; model?: string; finished?: boolean; spawnDepth?: number }

/** Each helper transcript of a session, with what its .meta.json says. */
export function helperFiles(transcript: string | null): { id: string; file: string; meta: HelperMeta }[] {
  if (!transcript) return []
  const dir = join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => {
      const file = join(dir, f)
      let meta: HelperMeta = {}
      try {
        meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
      } catch {
        /* no meta yet */
      }
      return { id: f.replace(/^agent-/, '').replace(/\.jsonl$/, ''), file, meta }
    })
}

const helperStatus = (meta: HelperMeta, changed: number, now: number): SubAgent['status'] =>
  meta.finished ? 'done' : now - changed < 2 * 60_000 ? 'working' : 'quiet'

export type HelperState = Pick<SubAgent, 'id' | 'model' | 'status' | 'startedAt' | 'changedAt'>

/** What a transcript's opening says; it never changes, so it is read until found and then kept. */
const heads = new Map<string, { startedAt: string; model: string; noModel: boolean }>()

function headOf(file: string, needModel: boolean): { startedAt: string | null; model: string } {
  const kept = heads.get(file)
  if (kept && (kept.model || kept.noModel || !needModel)) return kept
  const buffer = Buffer.alloc(256 * 1024)
  const fd = openSync(file, 'r')
  let size = 0
  try {
    size = readSync(fd, buffer, 0, buffer.length, 0)
  } finally {
    closeSync(fd)
  }
  let startedAt: string | null = null
  let model = ''
  for (const raw of buffer.toString('utf8', 0, size).split('\n')) {
    try {
      const e = JSON.parse(raw) as Line
      startedAt ??= e.timestamp ?? null
      model ||= e.message?.model ?? ''
    } catch {
      /* a blank, cut or half-written line */
    }
    if (startedAt && (model || !needModel)) break
  }
  // A full head with no model will never hold one; a shorter file may yet get it.
  if (startedAt) heads.set(file, { startedAt, model, noModel: needModel && !model && size === buffer.length })
  return { startedAt, model }
}

/**
 * The cheap look at a session's helpers, for the 1 s tick: each one's meta file, last write and first lines only,
 * never the whole transcript.
 */
export function helperStates(transcript: string | null, now = Date.now()): HelperState[] {
  return helperFiles(transcript).map(({ id, file, meta }) => {
    const changed = statSync(file).mtimeMs
    const head = headOf(file, !meta.model)
    return { id, model: shortModel(meta.model ?? head.model), status: helperStatus(meta, changed, now), startedAt: head.startedAt, changedAt: changed }
  })
}

/** The sub-agents a session has started, oldest first. A transcript untouched for 2 minutes and not finished is quiet. */
export function subAgents(transcript: string | null, now = Date.now()): SubAgent[] {
  const out: SubAgent[] = []
  for (const { id, file, meta } of helperFiles(transcript)) {
    const entries = transcriptLines(file)
    const u = usageOf(entries)
    const changed = statSync(file).mtimeMs
    out.push({
      id,
      task: meta.description ?? 'n/a (NO-DESCRIPTION)',
      type: meta.agentType ?? 'n/a',
      model: shortModel(meta.model ?? u.model),
      status: helperStatus(meta, changed, now),
      tokens: u.tokens,
      startedAt: entries.find((e) => e.timestamp)?.timestamp ?? null,
      changedAt: changed,
      depth: typeof meta.spawnDepth === 'number' && Number.isFinite(meta.spawnDepth) ? meta.spawnDepth : null
    })
  }
  return out.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
}

/** The session's last `n` tool calls, newest first. */
export function recentActivity(transcript: string | null, n = 6): Activity[] {
  if (!transcript) return []
  const out: Activity[] = []
  for (const e of transcriptLines(transcript)) {
    if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue
    for (const c of e.message.content as { type?: string; name?: string; input?: Record<string, unknown> }[]) {
      if (c.type !== 'tool_use' || !c.name) continue
      const i = c.input ?? {}
      const arg = String(i.description ?? i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.query ?? '').replace(/\s+/g, ' ').slice(0, 120)
      out.push({ at: e.timestamp ?? '', text: arg ? `${c.name.replace(/^mcp__\w+__/, '')}: ${arg}` : c.name })
    }
  }
  return out.slice(-n).reverse()
}
