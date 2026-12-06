// The usage ledger (2026-11-24): where Jarvis's plan use goes, from the REAL token figures the claude CLI writes into
// its session transcripts (message.usage per API call). Nothing is estimated. One row per model call, with a short
// source label (never any message text), kept in the profile folder and capped. Transcripts are read incrementally
// (each file's offset is remembered), bad lines are skipped, and a message the CLI wrote several times (one line per
// streamed content block) counts once.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

export type Kind = 'director' | 'lead' | 'sub' | 'brief' | 'helper' | 'session'

/** One model call. `i` fresh input, `cw` newly cached, `cr` read from cache, `o` output; `tc` tool calls in the message. */
export interface Row {
  t: number
  /** Short source label: director, front voice, lead:<project>, brief, helper:<folder>, session:<id>. */
  src: string
  k: Kind
  /** A sub-agent's own id (its transcript's name), when k is 'sub'. */
  ag?: string
  sid: string
  m: string
  i: number
  cw: number
  cr: number
  o: number
  /** The advisor's tokens in this call, in none of the figures above. Rows stored before it was read lack it. */
  adv?: number
  tc: number
  /** The turn (user message or event) this call answered; main conversations only. */
  tn?: string
  id: string
}

/** The incoming prompt of one turn: its length and whether it was an injected event (starts with a bracket), no text. */
export interface PromptRow {
  p: 1
  t: number
  src: string
  tn: string
  ch: number
  ev: boolean
}

export interface FileState {
  off: number
  turn?: string
  seq: number
  /** Tool calls so far of the most recent message ids, so a message split over several lines keeps its total. */
  recent: Record<string, number>
  src?: string
  k?: Kind
  ag?: string
  ignore?: boolean
}

export interface Meta {
  src: string
  k: Kind
  ag?: string
}

interface Entry {
  type?: string
  uuid?: string
  timestamp?: string
  sessionId?: string
  cwd?: string
  isSidechain?: boolean
  isMeta?: boolean
  message?: { id?: string; model?: string; usage?: Record<string, number>; content?: unknown }
}

const RECENT = 64
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.round(x) : 0)

/** The advisor's tokens in one call's usage (all four kinds): the top-level figures leave them out. */
export function advisorOf(usage: unknown): number {
  const list = (usage as { iterations?: unknown } | null | undefined)?.iterations
  if (!Array.isArray(list)) return 0
  return (list as (Record<string, unknown> | null)[]).reduce((n, x) => (x?.type === 'advisor_message' ? n + num(x.input_tokens) + num(x.cache_creation_input_tokens) + num(x.cache_read_input_tokens) + num(x.output_tokens) : n), 0)
}

/** The advisor's tokens over transcript entries; a message written on several lines counts once. */
export function advisorSum(entries: { type?: string; message?: { id?: string; usage?: unknown } }[]): number {
  const seen = new Map<string, number>()
  for (const e of entries) if (e.type === 'assistant' && e.message?.id && e.message.usage) seen.set(e.message.id, advisorOf(e.message.usage))
  return [...seen.values()].reduce((a, b) => a + b, 0)
}

const textOf = (content: unknown): string | null => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = content as { type?: string; text?: string }[]
  const texts = parts.filter((c) => c?.type === 'text' && typeof c.text === 'string')
  return texts.length ? texts.map((c) => c.text).join('\n') : null
}

/**
 * Reads transcript lines into rows. Pure but for `st`, which it advances (the open turn, recent tool-call counts).
 * A message written on several lines comes out once, with its last usage figures and all its tool calls.
 */
export function parseLines(text: string, meta: Meta, st: FileState, fallbackT: number): (Row | PromptRow)[] {
  const out: (Row | PromptRow)[] = []
  const calls = new Map<string, Row>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let e: Entry
    try {
      e = JSON.parse(line) as Entry
    } catch {
      continue
    }
    if (!e || typeof e !== 'object') continue
    const t = Date.parse(e.timestamp ?? '') || fallbackT
    const m = e.message
    if (e.type === 'user' && m && !e.isSidechain && !e.isMeta && meta.k !== 'sub') {
      const txt = textOf(m.content)
      if (txt !== null && txt.trim()) {
        st.turn = (e.uuid ?? `t${st.seq}`).slice(0, 8)
        st.seq++
        out.push({ p: 1, t, src: meta.src, tn: st.turn, ch: txt.length, ev: txt.trimStart().startsWith('[') })
      }
      continue
    }
    if (e.type !== 'assistant' || !m?.usage || typeof m.id !== 'string' || !m.id) continue
    if (!m.model || m.model === '<synthetic>') continue
    const id = m.id.slice(-14)
    const tools = Array.isArray(m.content) ? (m.content as { type?: string }[]).filter((c) => c?.type === 'tool_use').length : 0
    st.recent[id] = (st.recent[id] ?? 0) + tools
    const sub = meta.k === 'sub' || e.isSidechain === true
    const row: Row = {
      t, src: meta.src, k: sub ? 'sub' : meta.k, sid: (e.sessionId ?? '').slice(0, 8), m: m.model,
      i: num(m.usage.input_tokens), cw: num(m.usage.cache_creation_input_tokens), cr: num(m.usage.cache_read_input_tokens), o: num(m.usage.output_tokens),
      adv: advisorOf(m.usage),
      tc: st.recent[id], id
    }
    if (sub) row.ag = meta.ag ?? 'sidechain'
    else if (st.turn) row.tn = st.turn
    calls.set(id, row)
  }
  const keys = Object.keys(st.recent)
  if (keys.length > RECENT) for (const k of keys.slice(0, keys.length - RECENT)) delete st.recent[k]
  return [...out, ...calls.values()]
}

/**
 * The ledger source of a lead session: `lead:<project>`, and `lead:<project>/<wt>` for a worktree lead (id `lead-<project>--<wt>`;
 * a project slug holds at most one dash in a row, so the first double dash splits). Rows written before worktrees keep the old form.
 */
export function leadSrc(id: string): string {
  const rest = id.replace(/^lead-/, '')
  const at = rest.indexOf('--')
  return at < 0 ? `lead:${rest}` : `lead:${rest.slice(0, at)}/${rest.slice(at + 2)}`
}

/** Rows kept per file before the older file is dropped (about 200 bytes each). */
export const MAX_BYTES = 8 * 1024 * 1024
/** Rows older than this are of no use to a weekly figure. */
export const RETENTION_MS = 8 * 24 * 3_600_000

export interface Run {
  kind: string
  start: number
  end: number
}

export interface LedgerOptions {
  /** Jarvis's data folder (the profile folder). */
  dir: string
  /** Where the claude CLI keeps its sessions; default ~/.claude (or CLAUDE_CONFIG_DIR). */
  claudeDir?: string
  /** The transcripts Jarvis knows by name: the Director, the front voice and each lead. */
  registry: () => { file: string; src: string; k: Kind }[]
  /** Other sessions Jarvis starts are found by their folder: a session whose cwd is under a prefix gets the label, where {sub} is the folder below the prefix. First match wins. */
  cwdRules?: { prefix: string; src: string; k: Kind }[]
  maxBytes?: number
  retentionMs?: number
  now?: () => number
}

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

function headCwd(file: string): string | null {
  let fd = -1
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.alloc(256 * 1024)
    const n = readSync(fd, buf, 0, buf.length, 0)
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      const c = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line)
      if (c) {
        try {
          return JSON.parse(`"${c[1]}"`) as string
        } catch {
          return null
        }
      }
    }
  } catch {
    /* unreadable */
  } finally {
    if (fd >= 0) closeSync(fd)
  }
  return null
}

/** Where the claude CLI keeps its sessions. */
export const claudeDirOf = (override?: string): string => override ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')

export function createLedger(o: LedgerOptions) {
  const now = o.now ?? Date.now
  const maxBytes = o.maxBytes ?? MAX_BYTES
  const retention = o.retentionMs ?? RETENTION_MS
  const claudeDir = claudeDirOf(o.claudeDir)
  const rowsFile = join(o.dir, 'usage-ledger.jsonl')
  const oldFile = join(o.dir, 'usage-ledger.old.jsonl')
  const stateFile = join(o.dir, 'usage-ledger-state.json')
  mkdirSync(o.dir, { recursive: true })

  const rows = new Map<string, Row>()
  const prompts = new Map<string, PromptRow>()
  let files: Record<string, FileState> = {}
  let runs: Run[] = []
  const extraRules: { prefix: string; src: string; k: Kind }[] = []
  let version = 0

  const add = (r: Row | PromptRow): void => {
    if ('p' in r) prompts.set(r.tn, r)
    else rows.set(r.id, r)
  }
  const prune = (): void => {
    const cut = now() - retention
    for (const [k, r] of rows) if (r.t < cut) rows.delete(k)
    for (const [k, r] of prompts) if (r.t < cut) prompts.delete(k)
  }
  function load(): void {
    for (const f of [oldFile, rowsFile]) {
      if (!existsSync(f)) continue
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          add(JSON.parse(line) as Row | PromptRow)
        } catch {
          /* a line being written */
        }
      }
    }
    try {
      const s = JSON.parse(readFileSync(stateFile, 'utf8')) as { files?: Record<string, FileState>; runs?: Run[] }
      files = s.files ?? {}
      runs = Array.isArray(s.runs) ? s.runs : []
    } catch {
      files = {}
      runs = []
    }
    prune()
  }
  load()

  const saveState = (): void => {
    const cut = now() - retention
    // Forget files that are gone (checked only once the list is long).
    if (Object.keys(files).length > 500) for (const f of Object.keys(files)) if (!existsSync(f)) delete files[f]
    runs = runs.filter((r) => r.end >= cut)
    try {
      writeFileSync(stateFile, JSON.stringify({ files, runs }))
    } catch {
      /* kept in memory */
    }
  }

  /** Past the cap the current file becomes the old one (the one before it is dropped), so the ledger stays bounded. */
  function rotate(): void {
    try {
      if (existsSync(rowsFile) && statSync(rowsFile).size > maxBytes) {
        rmSync(oldFile, { force: true })
        renameSync(rowsFile, oldFile)
      }
    } catch {
      /* try again next time */
    }
  }

  const rules = (): { prefix: string; src: string; k: Kind }[] => [...(o.cwdRules ?? []), ...extraRules].map((r) => ({ ...r, prefix: norm(r.prefix) }))

  /** Which source a transcript belongs to; null when Jarvis did not start it. */
  function classify(file: string, parent: string | null, reg: Map<string, { src: string; k: Kind }>): Meta | null {
    const own = reg.get(norm(file))
    if (own) return { src: own.src, k: own.k }
    const sub = parent ? basename(file, '.jsonl') : undefined
    const par = parent ? reg.get(norm(parent)) : undefined
    if (par) return { src: par.src, k: 'sub', ag: sub }
    let st = files[file]
    if (!st) st = files[file] = { off: 0, seq: 0, recent: {} }
    if (st.ignore === undefined && st.src === undefined) {
      const cwd = headCwd(file)
      const c = cwd ? norm(cwd) : null
      const hit = c ? rules().find((r) => c === r.prefix || c.startsWith(r.prefix + '/')) : undefined
      if (hit && c) {
        st.src = hit.src.replace('{sub}', c.slice(hit.prefix.length + 1).split('/')[0] || 'root')
        st.k = hit.k
      } else if (c) st.ignore = true
      else return null // no cwd yet: look again next time
    }
    if (st.ignore || !st.src) return null
    return { src: st.src, k: parent ? 'sub' : (st.k ?? 'session'), ag: sub }
  }

  function candidates(): { file: string; parent: string | null; mtime: number }[] {
    const out: { file: string; parent: string | null; mtime: number }[] = []
    const root = join(claudeDir, 'projects')
    if (!existsSync(root)) return out
    const cut = now() - retention
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const dir = join(root, d.name)
      let list
      try {
        list = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const f of list) {
        const p = join(dir, f.name)
        try {
          if (f.isFile() && f.name.endsWith('.jsonl')) {
            const mt = statSync(p).mtimeMs
            if (mt >= cut) out.push({ file: p, parent: null, mtime: mt })
          } else if (f.isDirectory()) {
            const sub = join(p, 'subagents')
            if (!existsSync(sub)) continue
            for (const s of readdirSync(sub)) {
              if (!s.endsWith('.jsonl')) continue
              const sp = join(sub, s)
              const mt = statSync(sp).mtimeMs
              if (mt >= cut) out.push({ file: sp, parent: join(dir, `${f.name}.jsonl`), mtime: mt })
            }
          }
        } catch {
          /* gone while reading */
        }
      }
    }
    return out
  }

  let lastRefresh = 0
  /** Reads what the transcripts have gained since last time. Returns the number of new rows. */
  function refresh(minGapMs = 0): number {
    const t0 = now()
    if (minGapMs && t0 - lastRefresh < minGapMs) return 0
    lastRefresh = t0
    const reg = new Map(o.registry().map((r) => [norm(r.file), { src: r.src, k: r.k }]))
    let added = 0
    const out: string[] = []
    for (const c of candidates()) {
      const meta = classify(c.file, c.parent, reg)
      if (!meta) continue
      const st = files[c.file] ?? (files[c.file] = { off: 0, seq: 0, recent: {} })
      let size: number
      try {
        size = statSync(c.file).size
      } catch {
        continue
      }
      if (size < st.off) Object.assign(st, { off: 0, turn: undefined, recent: {} })
      if (size === st.off) continue
      let fd = -1
      try {
        fd = openSync(c.file, 'r')
        const buf = Buffer.alloc(size - st.off)
        const n = readSync(fd, buf, 0, buf.length, st.off)
        const text = buf.subarray(0, n).toString('utf8')
        // Only whole lines: a half-written last line is read next time.
        const end = text.lastIndexOf('\n')
        if (end < 0) continue
        st.off += Buffer.byteLength(text.slice(0, end + 1), 'utf8')
        for (const r of parseLines(text.slice(0, end + 1), meta, st, c.mtime)) {
          add(r)
          out.push(JSON.stringify(r))
          added++
        }
      } catch {
        /* unreadable now; again next time */
      } finally {
        if (fd >= 0) closeSync(fd)
      }
    }
    if (out.length) {
      try {
        appendFileSync(rowsFile, out.join('\n') + '\n')
      } catch {
        /* kept in memory */
      }
      rotate()
      prune()
      version++
    }
    saveState()
    return added
  }

  return {
    refresh,
    /** Rows (one per model call) and prompts, deduped, for the roll-ups. */
    data: (): { rows: Row[]; prompts: PromptRow[]; runs: Run[]; version: number } => ({ rows: [...rows.values()], prompts: [...prompts.values()], runs, version }),
    /** Marks a brief or recap run, so its rows read as that kind of run. */
    noteRun(kind: string, start: number, end: number): void {
      runs.push({ kind, start, end })
      version++
      saveState()
    },
    /** Another helper session (for example the post watcher) found by its folder rather than by name. */
    addCwdRule(prefix: string, src: string, k: Kind = 'helper'): void {
      extraRules.push({ prefix, src, k })
    },
    files: { rowsFile, oldFile, stateFile }
  }
}

export type Ledger = ReturnType<typeof createLedger>
