// The deep review's detectors: code only, no model. They read one session's transcript lines, its ledger rows and the
// guard's refusal log, and list the moments where tokens or time were lost, each with an exact quote. Tokens come only
// from real ledger rows (a row's id is the last 14 characters of the transcript message id; a sub-agent's rows are
// found by `ag`); an event no row can be matched to carries no `tokens`. Minutes come from timestamps only.
// Transcript and log text is data: quotes are cut to 200 characters and stripped of quote marks.
import { billable, tok, type TaskSpan } from './breakdown.ts'
import { quoteless, taskRows, type TaskTranscripts } from './debrief.ts'
import type { Line } from './leadinfo.ts'
import { leadSrc, type Row } from './ledger.ts'
import type { DigestEvent, FindingKind, SessionDigest } from './reviewTypes.ts'

const MIN = 60_000
const GAP_MS = 20 * MIN
const REBUILD_GAP_MS = 5 * MIN
const REBUILD_CW = 20_000
const BLOAT_CR = 150_000
const BLOAT_CALLS = 3
const FAN_TURN = 3
const FAN_SESSION = 8
const LOOP = 3
const REREAD = 3
const QUOTE_MAX = 200
const AGENT_TOOLS = new Set(['Agent', 'Task'])

export interface RefusalLine {
  /** The guard's lead id, e.g. "lead-<project>". */
  lead: string
  at: number
  tool: string
  /** The approval key. */
  key: string
  /** The guard's own wording of the action, without quote marks. */
  what: string
  reason: string
}

/** The guard's refusal log (the rotated file first, then the current one), oldest first. Bad lines are skipped; the text is data only. */
export function parseRefusals(current: string | null, old: string | null): RefusalLine[] {
  const out: RefusalLine[] = []
  for (const text of [old, current]) {
    for (const l of (text ?? '').split('\n')) {
      try {
        const x = JSON.parse(l) as Record<string, unknown> | null
        if (!x || typeof x !== 'object' || typeof x.lead !== 'string' || typeof x.at !== 'number' || !Number.isFinite(x.at)) continue
        const tool = quoteless(String(x.tool ?? ''), 60)
        out.push({ lead: x.lead, at: x.at, tool, key: quoteless(String(x.key ?? ''), QUOTE_MAX), what: quoteless(String(x.what ?? '') || tool, QUOTE_MAX), reason: quoteless(String(x.reason ?? ''), QUOTE_MAX) })
      } catch {
        /* a line being written */
      }
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

export interface DetectInput {
  key: string
  src: string
  sids: string[]
  entries: Line[]
  rows: Row[]
  refusals: RefusalLine[]
  t0: number
  t1: number
  problem: string | null
}

type Raw = Omit<DigestEvent, 'id'>
type Ext = Line & { subtype?: string; isCompactSummary?: boolean; isSidechain?: boolean; agentId?: string; content?: unknown; toolUseResult?: { agentId?: unknown } }
interface Block { type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean; content?: unknown }
interface Tool { id: string; name: string; input: Record<string, unknown>; t: number; mid: string }
interface Turn { mid: string; t: number; index: number; text: string; tools: Tool[]; cw: number; cr: number }
interface Item { e: Ext; t: number }

const mins = (ms: number): number => Math.round(ms / 6000) / 10
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const blocksOf = (e: Ext): Block[] => (Array.isArray(e.message?.content) ? (e.message!.content as Block[]).filter((b) => b && typeof b === 'object') : [])
const textOf = (e: Ext): string => {
  const c = e.message?.content ?? e.content
  if (typeof c === 'string') return c
  return Array.isArray(c) ? (c as Block[]).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ') : ''
}
const resultText = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? (c as { text?: unknown }[]).map((x) => (typeof x?.text === 'string' ? x.text : '')).join(' ') : '')
const toolSummary = (t: Tool | undefined): string => (t ? `${t.name} ${String(t.input.file_path ?? t.input.command ?? t.input.description ?? '')}`.trim() : '')
const describe = (t: Tool): string => String(t.input.description ?? t.input.prompt ?? t.name)
const quote = (q: string, fallback: string): string => quoteless(q, QUOTE_MAX) || fallback

function ev(kind: FindingKind, t: number, q: string, detail: string, tokens?: number, minutes?: number): Raw {
  return { kind, t, quote: quote(q, 'n/a (no text)'), detail, ...(tokens !== undefined ? { tokens } : {}), ...(minutes !== undefined ? { minutes } : {}) }
}

/** Sorted by time, then numbered `${key}-E${n}`. */
function numbered(key: string, events: Raw[]): DigestEvent[] {
  return events.map((e, n) => ({ e, n })).sort((a, b) => a.e.t - b.e.t || a.n - b.n).map(({ e }, n) => ({ id: `${key}-E${n + 1}`, ...e }))
}

export function detectSession(i: DetectInput): SessionDigest {
  const rows = i.rows.filter((r) => r.t >= i.t0 && r.t <= i.t1)
  const byId = new Map<string, Row>()
  for (const r of rows) if (!byId.has(r.id)) byId.set(r.id, r)
  const rowOf = (mid: string | undefined): Row | undefined => (mid ? byId.get(mid.slice(-14)) : undefined)
  const sumRows = (list: Row[]): number | undefined => {
    const unique = [...new Set(list)]
    return unique.length ? unique.reduce((s, r) => s + billable(r), 0) : undefined
  }
  const callsTokens = (mids: string[]): number | undefined => sumRows([...new Set(mids)].flatMap((m) => rowOf(m) ?? []))
  const agentTokens = (uses: Tool[]): number | undefined =>
    sumRows(uses.flatMap((u) => { const id = links.get(u.id); return id ? rows.filter((r) => r.ag === `agent-${id}` || r.ag === id) : [] }))

  // Lines in the span, each uuid once (a resumed session repeats earlier lines), in time order.
  const seen = new Set<string>()
  const items: Item[] = []
  for (const l of i.entries) {
    const e = l as Ext
    const t = Date.parse(e.timestamp ?? '')
    if (!(t >= i.t0 && t <= i.t1)) continue
    if (e.uuid) {
      if (seen.has(e.uuid)) continue
      seen.add(e.uuid)
    }
    items.push({ e, t })
  }
  items.sort((a, b) => a.t - b.t)

  // The sub-agent each Agent/Task call started, as the tool result names it.
  const links = new Map<string, string>()
  for (const { e } of items) {
    const id = e.toolUseResult?.agentId
    if (e.type !== 'user' || typeof id !== 'string') continue
    for (const b of blocksOf(e)) if (b.type === 'tool_result' && b.tool_use_id) links.set(b.tool_use_id, id)
  }

  const out: Raw[] = []
  const agentUses: Tool[] = []
  const scopes = new Map<string, Item[]>()
  for (const it of items) scopes.set(it.e.agentId ?? (it.e.isSidechain ? 'side' : ''), [...(scopes.get(it.e.agentId ?? (it.e.isSidechain ? 'side' : '')) ?? []), it])

  for (const list of scopes.values()) {
    const turns = new Map<string, Turn>()
    const tools = new Map<string, Tool>()
    list.forEach(({ e, t }, index) => {
      if (e.type !== 'assistant') return
      const mid = e.message?.id ?? e.uuid ?? `line${index}`
      const turn = turns.get(mid) ?? { mid, t, index, text: '', tools: [], cw: 0, cr: 0 }
      turn.text = [turn.text, textOf(e)].filter(Boolean).join(' ')
      turn.cw = Math.max(turn.cw, num(e.message?.usage?.cache_creation_input_tokens))
      turn.cr = Math.max(turn.cr, num(e.message?.usage?.cache_read_input_tokens))
      for (const b of blocksOf(e)) {
        if (b.type !== 'tool_use' || !b.id || tools.has(b.id)) continue
        const tool: Tool = { id: b.id, name: String(b.name ?? ''), input: b.input && typeof b.input === 'object' ? b.input : {}, t, mid }
        tools.set(b.id, tool)
        turn.tools.push(tool)
      }
      turns.set(mid, turn)
    })
    const nextRow = (from: number): Row | undefined => {
      for (let k = from + 1; k < list.length; k++) if (list[k].e.type === 'assistant') return rowOf(list[k].e.message?.id)
      return undefined
    }
    const turnQuote = (t: Turn): string => t.text || toolSummary(t.tools[0])

    // compaction and stop-hook
    let fresh = false
    list.forEach(({ e, t }, k) => {
      if (e.type === 'assistant') fresh = false
      const text = textOf(e)
      if (e.type === 'user' && e.isMeta && text.startsWith('Stop hook feedback:')) out.push(ev('stop-hook', t, text, 'a stop hook blocked the session from ending', nextRow(k) && billable(nextRow(k)!)))
      const marker = e.subtype === 'compact_boundary' || e.isCompactSummary === true || (e.type === 'user' && text.startsWith('This session is being continued from a previous conversation'))
      if (marker && !fresh) {
        fresh = true
        const r = nextRow(k)
        out.push(ev('compaction', t, text || 'compact_boundary', 'the context was compacted', r && billable(r)))
      }
    })

    // tool errors and error loops
    const errors: { t: number; name: string; msg: string; mid: string | undefined }[] = []
    for (const { e, t } of list) {
      if (e.type !== 'user') continue
      for (const b of blocksOf(e)) {
        if (b.type !== 'tool_result' || b.is_error !== true) continue
        const tool = b.tool_use_id ? tools.get(b.tool_use_id) : undefined
        errors.push({ t, name: tool?.name || 'a tool', msg: quoteless(resultText(b.content), QUOTE_MAX), mid: tool?.mid })
      }
    }
    for (const x of errors) out.push(ev('tool-error', x.t, x.msg, `${x.name} failed`, x.mid ? callsTokens([x.mid]) : undefined))
    const same = new Map<string, typeof errors>()
    for (const x of errors) same.set(`${x.name}\u0000${x.msg.slice(0, 120).toLowerCase()}`, [...(same.get(`${x.name}\u0000${x.msg.slice(0, 120).toLowerCase()}`) ?? []), x])
    for (const g of same.values()) {
      if (g.length < LOOP) continue
      out.push(ev('error-loop', g[0].t, g[0].msg, `${g[0].name} failed the same way ${g.length} times`, callsTokens(g.flatMap((x) => (x.mid ? [x.mid] : []))), mins(g[g.length - 1].t - g[0].t)))
    }

    // the same file read again and again
    const reads = new Map<string, Tool[]>()
    for (const tool of tools.values()) {
      const path = typeof tool.input.file_path === 'string' ? tool.input.file_path.replace(/\\/g, '/') : ''
      if (tool.name === 'Read' && path) reads.set(path, [...(reads.get(path) ?? []), tool])
    }
    for (const [path, g] of reads) {
      if (g.length < REREAD) continue
      out.push(ev('reread', g[REREAD - 1].t, path, `Read ${quoteless(path, 120)} ${g.length} times`, callsTokens(g.slice(1).map((x) => x.mid))))
    }

    // fan-out in one turn; the session-wide count is judged below
    for (const turn of turns.values()) {
      const uses = turn.tools.filter((x) => AGENT_TOOLS.has(x.name))
      agentUses.push(...uses)
      if (uses.length >= FAN_TURN) out.push(ev('fan-out', turn.t, describe(uses[0]), `${uses.length} sub-agents started in one turn`, agentTokens(uses)))
    }

    // gaps
    list.forEach(({ t }, k) => {
      if (k === 0) return
      const prev = list[k - 1]
      const gap = t - prev.t
      if (gap > GAP_MS) {
        let last: Turn | undefined
        for (let j = k - 1; j >= 0 && !last; j--) if (list[j].e.type === 'assistant') last = turns.get(list[j].e.message?.id ?? list[j].e.uuid ?? `line${j}`)
        const asked = prev.e.type === 'assistant' && !!last && (/\?\s*$/.test(last.text.trim()) || last.tools.some((x) => x.name === 'AskUserQuestion'))
        const q = (prev.e.type === 'assistant' && last ? turnQuote(last) : '') || textOf(prev.e) || (last ? turnQuote(last) : '') || String(prev.e.type ?? 'line')
        out.push(ev(asked ? 'user-wait' : 'idle', prev.t, q, `${mins(gap)} minutes with nothing happening${asked ? ', after a question to the user' : ''}`, undefined, mins(gap)))
      }
    })

    // cache rebuilds and context bloat
    const bloat: Turn[] = []
    for (const turn of turns.values()) {
      const prev = turn.index > 0 ? list[turn.index - 1] : undefined
      if (prev && turn.t - prev.t >= REBUILD_GAP_MS && turn.cw > REBUILD_CW) {
        out.push(ev('cache-rebuild', turn.t, turnQuote(turn), `cache write of ${tok(turn.cw)} after a ${mins(turn.t - prev.t)} minute pause`, callsTokens([turn.mid]), mins(turn.t - prev.t)))
      }
      if (turn.cr > BLOAT_CR) bloat.push(turn)
    }
    if (bloat.length >= BLOAT_CALLS) {
      out.push(ev('context-bloat', bloat[0].t, turnQuote(bloat[0]), `${bloat.length} calls read more than ${tok(BLOAT_CR)} from cache (largest ${tok(Math.max(...bloat.map((x) => x.cr)))})`, callsTokens(bloat.map((x) => x.mid))))
    }
  }

  // Across the session: many sub-agents, and a reviewer that ran more than once.
  agentUses.sort((a, b) => a.t - b.t)
  if (agentUses.length >= FAN_SESSION) {
    const at = agentUses[FAN_SESSION - 1]
    out.push(ev('fan-out', at.t, describe(at), `${agentUses.length} sub-agents started in the session`, agentTokens(agentUses)))
  }
  const reviewers = agentUses.filter((x) => /review/i.test(String(x.input.subagent_type ?? '')))
  if (reviewers.length > 1) out.push(ev('repeat-review', reviewers[1].t, describe(reviewers[1]), `a reviewer sub-agent ran ${reviewers.length} times`, agentTokens(reviewers.slice(1))))

  // The guard's refusals.
  const refused = i.refusals.filter((r) => r.at >= i.t0 && r.at <= i.t1).sort((a, b) => a.at - b.at)
  for (const r of refused) out.push(ev('refusal', r.at, r.what, `${r.tool || 'a tool'} refused${r.reason ? `: ${r.reason}` : ''}`))
  const again = new Map<string, RefusalLine[]>()
  for (const r of refused) again.set(r.key || r.what, [...(again.get(r.key || r.what) ?? []), r])
  for (const g of again.values()) if (g.length > 1) out.push(ev('repeat-approval', g[1].at, g[0].what, `the same action was refused ${g.length} times`, undefined, mins(g[g.length - 1].at - g[0].at)))

  return { key: i.key, src: i.src, sids: i.sids, t0: i.t0, t1: i.t1, tokens: rows.reduce((s, r) => s + billable(r), 0), events: numbered(i.key, out), problem: i.problem }
}

export interface GatherInput {
  rows: Row[]
  spans: TaskSpan[]
  refusals: { current: string | null; old: string | null }
  readTranscripts: (sids: string[]) => TaskTranscripts
  t0: number
  t1: number
}

const SESSION_SRC = (src: string): boolean => src === 'director' || src === 'front voice' || src.startsWith('lead:') || src.startsWith('session:')

/** One digest per session in [t0, t1], most billable tokens first. */
export function gatherDigests(g: GatherInput): SessionDigest[] {
  const inSpan = g.rows.filter((r) => r.t >= g.t0 && r.t <= g.t1)
  // A sub-agent's row belongs to the session its sid names.
  const srcOfSid = new Map<string, string>()
  for (const r of inSpan) if (r.k !== 'sub') srcOfSid.set(r.sid, r.src)
  const bySrc = new Map<string, Row[]>()
  for (const r of inSpan) {
    const src = r.k === 'sub' ? (srcOfSid.get(r.sid) ?? r.src) : r.src
    if (SESSION_SRC(src)) bySrc.set(src, [...(bySrc.get(src) ?? []), r])
  }
  const sessions = [...bySrc].map(([src, list]) => ({ src, list, tokens: list.reduce((s, r) => s + billable(r), 0) }))
    .sort((a, b) => b.tokens - a.tokens || a.src.localeCompare(b.src))
  const refusals = parseRefusals(g.refusals.current, g.refusals.old)
  return sessions.map(({ src, list }, n) => {
    const key = `S${n + 1}`
    const own = list.filter((r) => r.k !== 'sub').sort((a, b) => a.t - b.t)
    const sids = [...new Set(own.map((r) => r.sid))]
    const tr = g.readTranscripts(sids)
    const digest = detectSession({
      key, src, sids, entries: tr.entries, rows: list, refusals: refusals.filter((r) => leadSrc(r.lead) === src), t0: g.t0, t1: g.t1, problem: tr.problem
    })
    const extra: Raw[] = []
    for (const sid of sids.slice(1)) {
      const first = own.find((r) => r.sid === sid)!
      extra.push(ev('restart', first.t, sid, `${sids.length} sessions of ${src} in the span: ${sids.join(', ')}`, billable(first)))
    }
    for (const span of g.spans) {
      const est = span.start.estimate?.tokens
      if (span.src !== src || span.t0 > g.t1 || span.t1 < g.t0 || typeof est !== 'number' || est <= 0) continue
      const used = taskRows(g.rows, span).reduce((s, r) => s + billable(r), 0)
      if (used <= 2 * est) continue
      extra.push(ev('over-estimate', Math.min(span.t1, g.t1), span.start.goal ?? String(span.start.taskId), `${span.start.taskId} used ${tok(used)} against an estimate of ${tok(est)}`, used - est))
    }
    if (!extra.length) return digest
    const { events } = digest
    return { ...digest, events: numbered(key, [...events.map(({ id: _id, ...rest }) => rest), ...extra]) }
  })
}
