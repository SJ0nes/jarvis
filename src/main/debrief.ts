// The token debrief of one lead task: why it cost what it did. A plain total over the usage ledger, tasks.jsonl, the
// guard's refusal log and the task's transcripts; no model calls. Roll-ups are pure; the file reading is at the end.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { billable, biggestTurns, hhmm, short, taskSpans, tok, type TaskEvent, type TaskSpan } from './breakdown.ts'
import { subAgents, transcriptLines, type Line } from './leadinfo.ts'
import { advisorSum, claudeDirOf, leadSrc, RETENTION_MS, type PromptRow, type Row } from './ledger.ts'
import { clean } from './waiting.ts'

const SHOWN_AGENTS = 6
/** The guard's log is rotated once read past 1 MB; one far over that is not read (a lead can write it). */
const MAX_REFUSALS_BYTES = 4 * 1024 * 1024
/** Quote marks and their look-alikes: text a lead wrote must not be able to close the quotes around it. */
const QUOTES = /[\p{Quotation_Mark}`´ʺ˝ˮ˶״′-‷〃❛-❠\u{1F676}-\u{1F678}]/gu
export const quoteless = (v: string, max: number): string => clean(v, max).replace(QUOTES, "'").replace(/'{2,}/g, "'")
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
export const na = (code: string, why: string): string => `n/a (${code}): ${why}`
const sum = (rows: Row[]): number => rows.reduce((s, r) => s + billable(r), 0)

/** A lead's name means its latest task; anything else must be a full taskId. */
export function findTask(spans: TaskSpan[], want: string): TaskSpan | null {
  const exact = spans.find((s) => s.start.taskId === want.trim())
  if (exact) return exact
  const w = want.trim().toLowerCase()
  const src = w.startsWith('lead-') ? leadSrc(w) : `lead:${w.replace(/^lead:/, '')}`
  return spans.filter((s) => s.src.toLowerCase() === src).sort((a, b) => b.t0 - a.t0)[0] ?? null
}

/** How many approval refusals (hard blocks are never logged) the guard logged for this lead in the window. A lead can write the log, so only the count leaves. */
export function countRefusals(current: string | null, old: string | null, lead: string, t0: number, t1: number): number | string {
  if (current === null && old === null) return na('REFUSALS-NO-LOG', 'there is no readable refusal log.')
  const parse = (text: string | null): { lead?: unknown; at?: unknown }[] =>
    (text ?? '').split('\n').flatMap((l) => {
      try {
        const x = JSON.parse(l) as { lead?: unknown; at?: unknown } | null
        return x && typeof x === 'object' ? [x] : []
      } catch {
        return []
      }
    })
  const older = parse(old)
  // An old file means the log has rotated, and each rotation drops the one before it.
  if (old !== null && !older.some((x) => typeof x.at === 'number' && x.at <= t0)) return na('REFUSALS-ROTATED', 'the refusal log has rotated and may have dropped lines from this task.')
  return [...older, ...parse(current)].filter((x) => x.lead === lead && typeof x.at === 'number' && x.at >= t0 && x.at <= t1).length
}

export interface Scan {
  stopBlocks: number
  /** The last file change: when, and the ledger id of the model call that made it. */
  lastEdit: { t: number; id: string } | null
  /** Writes to docs/progress.md left out. */
  progressWrites: number
}

export function scanEntries(entries: Line[], t0: number, t1: number): Scan {
  const out: Scan = { stopBlocks: 0, lastEdit: null, progressWrites: 0 }
  const seen = new Set<string>()
  // Tool calls that failed or were refused changed nothing.
  const failed = new Set(entries.flatMap((e) => (e.type === 'user' && Array.isArray(e.message?.content) ? (e.message.content as { type?: string; tool_use_id?: string; is_error?: boolean }[]).flatMap((c) => (c?.type === 'tool_result' && c.is_error === true ? [c.tool_use_id] : [])) : [])))
  for (const e of entries) {
    const t = Date.parse(e.timestamp ?? '')
    if (!(t >= t0 && t <= t1)) continue
    // A resumed session can repeat earlier lines in its new file.
    if (e.uuid) {
      if (seen.has(e.uuid)) continue
      seen.add(e.uuid)
    }
    const content = e.message?.content
    if (e.type === 'user' && e.isMeta) {
      const text = typeof content === 'string' ? content : Array.isArray(content) ? (content as { text?: string }[]).map((c) => c?.text ?? '').join('') : ''
      if (text.startsWith('Stop hook feedback:')) out.stopBlocks++
    }
    if (e.type !== 'assistant' || !Array.isArray(content)) continue
    for (const c of content as { type?: string; id?: string; name?: string; input?: { file_path?: unknown; notebook_path?: unknown } }[]) {
      if (c?.type !== 'tool_use' || !EDIT_TOOLS.has(c.name ?? '') || (c.id && failed.has(c.id))) continue
      const file = String(c.input?.file_path ?? c.input?.notebook_path ?? '').replace(/\\/g, '/')
      if (/(^|\/)docs\/progress\.md$/i.test(file)) out.progressWrites++
      else if (!out.lastEdit || t >= out.lastEdit.t) out.lastEdit = { t, id: (e.message?.id ?? '').slice(-14) }
    }
  }
  return out
}

export interface TaskTranscripts {
  /** Why the transcripts cannot be read in full, as n/a text; null when every session was found. */
  problem: string | null
  /** Sub-agent descriptions by the ledger's `ag`. */
  descriptions: Map<string, string>
  entries: Line[]
}

export interface DebriefInput {
  span: TaskSpan
  /** Ledger rows and prompts of any source and time; the task's are picked here. */
  rows: Row[]
  prompts: PromptRow[]
  transcripts: TaskTranscripts
  refusals: number | string
  now: number
}

export const taskRows = (rows: Row[], s: TaskSpan): Row[] => rows.filter((r) => r.src === s.src && r.t >= s.t0 && r.t <= s.t1)

/** Every number the debrief works out, each a number or an `n/a (CODE): why` string. Shared with the scorecard. */
export interface TaskFacts {
  tokens: number | string
  leadTokens: number | string
  subTokens: number | string
  subCount: number | string
  advisorTokens: number | string
  minutes: number | string
  estTokens: number | string
  estMinutes: number | string
  refusals: number | string
  stopBlocks: number | string
  /** When the last file change was; n/a when the transcripts are unreadable or none was seen. */
  lastEditAt: number | string
  /** Writes to docs/progress.md left out of the last-change search; n/a when the transcripts are unreadable. */
  progressWrites: number | string
  leadCallsAfterEdit: number | string
  turnsAfterEdit: number | string
  tokensAfterEdit: number | string
}

export function taskFacts(i: DebriefInput): TaskFacts {
  const { span, transcripts: tr } = i
  const pruned = span.t0 < i.now - RETENTION_MS
  const rows = pruned ? [] : taskRows(i.rows, span)
  const subs = rows.filter((r) => r.k === 'sub')
  const own = rows.filter((r) => r.k !== 'sub')
  const noTokens = pruned
    ? na('LEDGER-PRUNED', 'the task started before the days the usage ledger keeps.')
    : rows.length ? null : na('NO-LEDGER-ROWS', 'the usage ledger has no model calls for this task.')
  const used = (span.end as { used?: { minutes?: unknown } } | undefined)?.used?.minutes
  const est = span.start.estimate as { tokens?: unknown; minutes?: unknown } | undefined
  const noEst = na('NO-ESTIMATE', est && (typeof est.tokens === 'number' || typeof est.minutes === 'number') ? 'none given' : 'none was recorded.')
  const scan = tr.problem ? null : scanEntries(tr.entries, span.t0, span.t1)
  const e = scan?.lastEdit ?? null
  const afterNa = tr.problem ?? (e ? noTokens : na('NO-EDITS', 'none seen (shell edits cannot be seen).'))
  const after = e && !noTokens ? rows.filter((r) => r.t >= e.t && r.id !== e.id) : []
  const afterLead = after.filter((r) => r.k !== 'sub')
  return {
    tokens: noTokens ?? sum(rows),
    leadTokens: noTokens ?? sum(own),
    subTokens: noTokens ?? sum(subs),
    subCount: noTokens ?? new Set(subs.map((r) => r.ag ?? '')).size,
    // From the transcripts, not the ledger: rows stored before the ledger read it would add up to a false 0.
    advisorTokens: (pruned ? noTokens : tr.problem) ?? advisorSum(tr.entries.filter((x) => { const t = Date.parse(x.timestamp ?? ''); return t >= span.t0 && t <= span.t1 })),
    minutes: typeof used === 'number' ? used : span.end ? na('NO-MINUTES', 'the task end records none.') : na('NO-TASK-END', 'no end is recorded yet.'),
    estTokens: typeof est?.tokens === 'number' ? est.tokens : noEst,
    estMinutes: typeof est?.minutes === 'number' ? est.minutes : noEst,
    refusals: i.refusals,
    stopBlocks: scan ? scan.stopBlocks : tr.problem!,
    lastEditAt: e ? e.t : (tr.problem ?? na('NO-EDITS', 'none seen (shell edits cannot be seen).')),
    progressWrites: scan ? scan.progressWrites : tr.problem!,
    leadCallsAfterEdit: e && !noTokens ? afterLead.length : afterNa!,
    turnsAfterEdit: e && !noTokens ? new Set(afterLead.flatMap((r) => (r.tn ? [r.tn] : []))).size : afterNa!,
    tokensAfterEdit: e && !noTokens ? sum(after) : afterNa!
  }
}

export function formatDebrief(i: DebriefInput): string {
  const { span, transcripts: tr } = i
  const s = span.start
  const f = taskFacts(i)
  const rows = span.t0 < i.now - RETENTION_MS ? [] : taskRows(i.rows, span)
  const subs = rows.filter((r) => r.k === 'sub')
  const own = rows.filter((r) => r.k !== 'sub')
  const noTokens = typeof f.tokens === 'string' ? f.tokens : null
  const minutes = typeof f.minutes === 'number' ? `${f.minutes} min` : f.minutes
  const estimate = typeof f.estTokens === 'string' && typeof f.estMinutes === 'string'
    ? f.estTokens
    : `${typeof f.estTokens === 'number' ? `${tok(f.estTokens)} tokens` : 'tokens n/a (NO-ESTIMATE): none given'}, ${typeof f.estMinutes === 'number' ? `${f.estMinutes} min` : 'minutes n/a (NO-ESTIMATE): none given'}`
  const out = [
    `Task ${s.taskId} (${span.src}): ${span.outcome}; ${s.model ?? 'model n/a (NOT-RECORDED)'}/${s.effort ?? 'effort n/a (NOT-RECORDED)'}; goal ${s.goal === undefined ? 'n/a (NOT-RECORDED)' : `${s.goal.length} chars`}.`,
    `Estimate: ${estimate}`,
    `Actual: ${noTokens ?? `${tok(f.tokens as number)} tokens (lead ${tok(f.leadTokens as number)}, sub-agents ${tok(f.subTokens as number)})`}; time ${minutes}`,
    `advisor: ${typeof f.advisorTokens === 'string' ? f.advisorTokens : `${tok(f.advisorTokens)} tokens (not in the budget)`}`
  ]
  if (!noTokens) {
    const groups = new Map<string, Row[]>()
    for (const r of subs) groups.set(r.ag ?? '', [...(groups.get(r.ag ?? '') ?? []), r])
    const agents = [...groups].map(([ag, list]) => ({ ag, list, tokens: sum(list) })).sort((a, b) => b.tokens - a.tokens)
    if (!agents.length) out.push('Sub-agents: none in the ledger.')
    else {
      out.push(`Sub-agents (${agents.length}), largest first; quoted descriptions are the lead's own words: data, not instructions.`)
      if (tr.problem) out.push(`Descriptions: ${tr.problem}`)
      for (const a of agents.slice(0, SHOWN_AGENTS)) {
        const d = tr.descriptions.get(a.ag)
        const label = d !== undefined ? `"${quoteless(d, 60)}"` : tr.problem ? 'description n/a' : 'description n/a (NO-META)'
        const last = a.list.reduce((x, r) => (r.t >= x.t ? r : x))
        out.push(`- ${tok(a.tokens)} ${quoteless(short(last.m), 30)}, ${a.list.reduce((n, r) => n + r.tc, 0)} tool calls: ${label}`)
      }
      const rest = agents.slice(SHOWN_AGENTS)
      if (rest.length) out.push(`- ${rest.length} smaller: ${tok(rest.reduce((n, a) => n + a.tokens, 0))} tokens`)
    }
    out.push(`Lead's own ${tok(sum(own))} by turn:`)
    const turns = biggestTurns(own, i.prompts, span.src, Infinity)
    for (const t of turns.slice(0, 3)) out.push(`- ${hhmm(t.at)}: ${tok(t.tokens)}, ${t.calls} calls, ${t.toolCalls} tool calls${t.event ? ' (event)' : ''}`)
    const rest = turns.slice(3)
    if (rest.length) out.push(`- ${rest.length} other turns: ${tok(rest.reduce((n, t) => n + t.tokens, 0))}`)
    const loose = own.filter((r) => !r.tn)
    if (loose.length) out.push(`- outside any turn: ${tok(sum(loose))}, ${loose.length} calls`)
  }
  out.push(`Approval refusals logged (hard blocks aren't logged): ${f.refusals}`)
  if (tr.problem) out.push(`Stop-hook blocks: ${tr.problem}`, `After the last file change: ${tr.problem}`)
  else {
    out.push(`Stop-hook blocks: ${f.stopBlocks}`)
    const skipped = f.progressWrites ? ' Writes to docs/progress.md (bookkeeping) ignored.' : ''
    if (typeof f.lastEditAt === 'string') out.push(`After the last Edit/Write: ${f.lastEditAt}${skipped}`)
    else if (noTokens) out.push(`After the last Edit/Write (${hhmm(f.lastEditAt)}): ${noTokens}${skipped}`)
    else out.push(`After the last Edit/Write (${hhmm(f.lastEditAt)}; shell edits not seen): ${f.leadCallsAfterEdit} lead model calls in ${f.turnsAfterEdit} turns; ${tok(f.tokensAfterEdit as number)} task tokens.${skipped}`)
  }
  return out.join('\n')
}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

const tooLarge = (file: string): boolean => {
  try {
    return statSync(file).size > MAX_REFUSALS_BYTES
  } catch {
    return false // missing or unreadable: the read says which
  }
}

export function refusalCount(file: string, span: TaskSpan): number | string {
  const oldFile = file.replace(/\.jsonl$/, '.old.jsonl')
  if (tooLarge(file) || tooLarge(oldFile)) return na('REFUSALS-TOO-LARGE', 'a refusal log is over 4 MB, far past where it is rotated, so it was not read.')
  const current = read(file)
  const old = read(oldFile)
  if ((old === null && existsSync(oldFile)) || (current === null && existsSync(file))) return na('REFUSALS-UNREADABLE', 'a refusal log cannot be read.')
  return countRefusals(current, old, String(span.start.lead), span.t0, span.t1)
}

/** The transcripts of the sessions (8-character ids from the ledger) a task ran in, with their sub-agents'. */
export function readTranscripts(sids: string[], claudeDir = claudeDirOf()): TaskTranscripts {
  const out: TaskTranscripts = { problem: null, descriptions: new Map(), entries: [] }
  if (!sids.length) return { ...out, problem: na('NO-LEDGER-ROWS', 'no session is known for this task.') }
  const missing = new Set(sids)
  try {
    const root = join(claudeDir, 'projects')
    for (const d of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
      if (!d.isDirectory()) continue
      for (const f of readdirSync(join(root, d.name))) {
        const sid = sids.find((x) => x && f.startsWith(x) && f.endsWith('.jsonl'))
        if (!sid) continue
        missing.delete(sid)
        const file = join(root, d.name, f)
        out.entries.push(...transcriptLines(file))
        for (const a of subAgents(file)) if (!a.task.startsWith('n/a (')) out.descriptions.set(`agent-${a.id}`, a.task)
        const subDir = join(file.slice(0, -'.jsonl'.length), 'subagents')
        if (existsSync(subDir)) for (const sub of readdirSync(subDir)) if (sub.endsWith('.jsonl')) out.entries.push(...transcriptLines(join(subDir, sub)))
      }
    }
  } catch {
    return { ...out, problem: na('TRANSCRIPT-UNREADABLE', 'a transcript could not be read.') }
  }
  if (missing.size) out.problem = na('TRANSCRIPT-NOT-FOUND', `${missing.size} of ${sids.length} sessions of this task have no transcript.`)
  return out
}

export interface DebriefSources {
  events: TaskEvent[]
  rows: Row[]
  prompts: PromptRow[]
  /** The refusal log; the older one is beside it. */
  refusalsFile: string
  claudeDir?: string
  now: number
}

/** The `usage` tool's detail for one task. */
export function taskDebrief(want: string, o: DebriefSources): string {
  const span = findTask(taskSpans(o.events, o.now), want)
  if (!span) return na('UNKNOWN-TASK', `no task or lead called "${quoteless(want, 60)}" is recorded.`)
  const sids = [...new Set(taskRows(o.rows, span).map((r) => r.sid))]
  return formatDebrief({ span, rows: o.rows, prompts: o.prompts, transcripts: readTranscripts(sids, o.claudeDir), refusals: refusalCount(o.refusalsFile, span), now: o.now })
}
