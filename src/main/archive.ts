// Free daily market-data archive: once each trading morning, raw option chains, Yahoo bars and the VIX are saved
// so expected-move methods can be tested later. Raw bodies are kept byte for byte (gzipped); merged bars are kept
// beside them. Requests run one at a time and politely. A value that cannot be read is never invented.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { localParts, validTime } from './brief.ts'
import { FetchError, finite, isList, isObject, reason, type Fetcher } from './connectors/http.ts'
import { CHART, UA } from './connectors/quotes.ts'
import { yahooSymbol } from './connectors/trading212.ts'

export interface ArchiveSymbol { symbol: string; options: boolean }
export interface ArchiveItem { symbol: string; kind: 'options' | 'daily' | '5m' | 'fred'; ok: boolean; file?: string; bytes?: number; reason?: string; fetchedAt: string }
export interface ArchiveRun { date: string; startedAt: string; finishedAt: string; items: ArchiveItem[]; skipped: string[] }
export interface ArchiveState { lastDate: string | null; attempts: number; lastAttemptAt: string | null; complete: boolean }

const NASDAQ_UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36', Accept: 'application/json' }
const FRED = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=VIXCLS'
const DAY = 86_400
const TIMEOUT_MS = 20_000
const RETRY_AFTER_MIN = 60
const MAX_ATTEMPTS = 3

export const archiveDir = (dataDir: string): string => join(dataDir, 'market-archive')

// --- Symbols ----------------------------------------------------------------------------------------------------
/** `extra` is the profile's own list, read as written by hand: not a list means none. */
export function archiveSymbols(holdingTickers: string[], extra?: unknown): { symbols: ArchiveSymbol[]; skipped: string[] } {
  const seen = new Map<string, ArchiveSymbol>()
  const skipped: string[] = []
  const add = (symbol: string, options: boolean): void => void (seen.has(symbol) || seen.set(symbol, { symbol, options }))
  for (const t of holdingTickers) {
    const y = yahooSymbol(t)
    if (y === null) skipped.push(`${t}: no Yahoo symbol known for this ticker`)
    else add(y, /_US_EQ$/.test(t))
  }
  add('SPY', true)
  add('QQQ', true)
  for (const e of isList(extra) ? extra : []) {
    if (typeof e !== 'string') {
      skipped.push(`${clip(JSON.stringify(e) ?? 'n/a')}: not text`)
      continue
    }
    const text = e.trim().toUpperCase()
    const name = text === 'BTC' ? 'BTC-USD' : text
    if (name.length > 12) skipped.push(`${clip(name)}: longer than 12 characters`)
    else if (/^[A-Z0-9]+-USD$/.test(name)) {
      if (seen.has(name)) continue
      add(name, false)
      skipped.push(`${name}: no option chain (crypto)`)
    } else if (/^[A-Z]+([.-][A-Z]+)?$/.test(name)) {
      if (!seen.has(name)) add(name.replace('.', '-'), true) // a holding such as VOD.L is already listed as written
    } else skipped.push(`${name || '""'}: not a symbol that can be archived`)
  }
  return { symbols: [...seen.values()], skipped }
}

// --- Files ------------------------------------------------------------------------------------------------------
function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Atomic write: a `.tmp` beside the file, then a rename. */
function writeAtomic(file: string, data: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

const safeName = (symbol: string): string => symbol.replace(/[^A-Za-z0-9._-]/g, '_')

export function readArchiveState(dir: string): ArchiveState {
  const empty: ArchiveState = { lastDate: null, attempts: 0, lastAttemptAt: null, complete: false }
  const s = readJson(join(dir, 'state.json'))
  if (!isObject(s)) return empty
  return {
    lastDate: typeof s.lastDate === 'string' ? s.lastDate : null,
    attempts: finite(s.attempts) && s.attempts >= 0 ? Math.floor(s.attempts) : 0,
    lastAttemptAt: typeof s.lastAttemptAt === 'string' ? s.lastAttemptAt : null,
    complete: s.complete === true
  }
}

function readIndex(dir: string, keepUnreadable = false): { runs: Record<string, ArchiveRun> } {
  const file = join(dir, 'index.json')
  const v = readJson(file)
  if (isObject(v) && isObject(v.runs)) return { runs: v.runs as Record<string, ArchiveRun> }
  if (keepUnreadable && existsSync(file)) copyFileSync(file, `${file}.unreadable`) // never lose a file we could not read
  return { runs: {} }
}

// --- Schedule ---------------------------------------------------------------------------------------------------
export function dueArchive(now: Date, s: { time: string; timeZone: string }, state: ArchiveState): string | null {
  if (!validTime(s.time)) return null
  let lp: ReturnType<typeof localParts>
  try {
    lp = localParts(now, s.timeZone)
  } catch {
    return null
  }
  if (lp.weekday < 1 || lp.weekday > 5) return null
  if (lp.minutes < Number(s.time.slice(0, 2)) * 60 + Number(s.time.slice(3))) return null
  if (state.lastDate !== lp.date) return lp.date
  if (state.complete || state.attempts >= MAX_ATTEMPTS || state.lastAttemptAt === null) return null
  const last = Date.parse(state.lastAttemptAt)
  return Number.isFinite(last) && now.getTime() - last >= RETRY_AFTER_MIN * 60_000 ? lp.date : null
}

// --- Fetching ---------------------------------------------------------------------------------------------------
type Raw = { ok: true; buf: Buffer } | { ok: false; why: string }

interface Net { fetcher: Fetcher; gapMs: number; retryMs: number; sleep: (ms: number) => Promise<void>; first: boolean }

/** One polite GET, kept as the exact bytes received; one retry after `retryMs` on a network error, non-2xx or bad body. */
async function getRaw(n: Net, url: string, headers: Record<string, string>, check: (text: string) => boolean): Promise<Raw> {
  if (!n.first) await n.sleep(n.gapMs)
  n.first = false
  let why = ''
  for (let i = 0; i < 2; i++) {
    if (i > 0) await n.sleep(n.retryMs)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const res = await n.fetcher(url, { method: 'GET', headers, signal: controller.signal })
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined)
        why = reason(new FetchError('http_error', res.status))
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (check(buf.toString('utf8'))) return { ok: true, buf }
      why = reason(new FetchError('bad_response'))
    } catch {
      why = reason(new FetchError(controller.signal.aborted ? 'timeout' : 'network'))
    } finally {
      clearTimeout(timer)
    }
  }
  return { ok: false, why }
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const chartResult = (text: string): Record<string, unknown> | null => {
  const v = parse(text)
  if (!isObject(v) || !isObject(v.chart) || !isList(v.chart.result)) return null
  const r = v.chart.result[0]
  return isObject(r) && isList(r.timestamp) && isObject(r.indicators) ? r : null
}

export type Bar = [number, number, number, number, number, number | null]

/** Bars from a Yahoo chart body. A bar without a real time, open, high, low and close is skipped, never filled in. */
function barsOf(text: string): Bar[] {
  const r = chartResult(text)
  if (!r) return []
  const ind = r.indicators as Record<string, unknown>
  const q = isList(ind.quote) && isObject(ind.quote[0]) ? ind.quote[0] : {}
  const col = (k: string): unknown[] => (isList(q[k]) ? q[k] : [])
  const [o, h, l, c, v] = ['open', 'high', 'low', 'close', 'volume'].map(col)
  const out: Bar[] = []
  const ts = r.timestamp as unknown[]
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    if (!finite(t) || !Number.isInteger(t) || !finite(o[i]) || !finite(h[i]) || !finite(l[i]) || !finite(c[i])) continue
    out.push([t, o[i] as number, h[i] as number, l[i] as number, c[i] as number, finite(v[i]) ? (v[i] as number) : null])
  }
  return out
}

function storedBars(file: string): Bar[] {
  const v = readJson(file)
  if (!isObject(v) || !isList(v.bars)) return []
  return v.bars.filter((b): b is Bar => isList(b) && b.length === 6 && finite(b[0]) && finite(b[4]))
}

function mergeBars(old: Bar[], fresh: Bar[]): Bar[] {
  const byT = new Map<number, Bar>()
  for (const b of old) byT.set(b[0], b)
  for (const b of fresh) byT.set(b[0], b)
  return [...byT.values()].sort((a, b) => a[0] - b[0])
}

const clip = (s: string): string => (s.length > 120 ? `${s.slice(0, 117)}...` : s)

function nasdaqProblem(text: string): string | null {
  const v = parse(text)
  if (!isObject(v)) return 'its answer was not in the expected shape'
  const st = isObject(v.status) ? v.status : {}
  if (st.rCode === 200 && v.data !== null && v.data !== undefined) return null
  const m = isList(st.bCodeMessage) && isObject(st.bCodeMessage[0]) ? st.bCodeMessage[0].errorMessage : undefined
  return typeof m === 'string' && m.trim() ? clip(m.trim()) : `it answered code ${typeof st.rCode === 'number' ? st.rCode : 'n/a'} with no data`
}

// --- The run ----------------------------------------------------------------------------------------------------
export async function runArchive(
  dir: string,
  symbols: ArchiveSymbol[],
  o: { now: Date; date: string; fetcher?: Fetcher; gapMs?: number; retryMs?: number; sleep?: (ms: number) => Promise<void>; skipped?: string[]; partial?: boolean }
): Promise<ArchiveRun> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error('the archive date must be YYYY-MM-DD')
  const startedAt = o.now.toISOString()
  const n: Net = {
    fetcher: o.fetcher ?? fetch,
    gapMs: o.gapMs ?? 1500,
    retryMs: o.retryMs ?? 5000,
    sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    first: true
  }
  const nowSec = Math.floor(o.now.getTime() / 1000)
  const items: ArchiveItem[] = []

  const save = (item: Omit<ArchiveItem, 'ok' | 'file' | 'bytes' | 'fetchedAt'>, rel: string, raw: Raw, fetchedAt: string): void => {
    if (!raw.ok) {
      items.push({ ...item, ok: false, reason: raw.why, fetchedAt })
      return
    }
    try {
      const gz = gzipSync(raw.buf)
      writeAtomic(join(dir, rel), gz)
      items.push({ ...item, ok: true, file: rel.replace(/\\/g, '/'), bytes: gz.length, fetchedAt })
    } catch {
      items.push({ ...item, ok: false, reason: 'the file could not be written', fetchedAt })
    }
  }

  const chart = async (sym: string, kind: 'daily' | '5m'): Promise<void> => {
    const interval = kind === 'daily' ? '1d' : '5m'
    const barsFile = join(dir, 'bars', kind, `${safeName(sym)}.json`)
    const old = storedBars(barsFile)
    const last = old.length ? old[old.length - 1][0] : null
    const start = kind === 'daily' ? (last === null ? nowSec - 5 * 365 * DAY : last - 10 * DAY) : last === null ? nowSec - 59 * DAY : Math.max(nowSec - 59 * DAY, last - DAY)
    const url = `${CHART}${encodeURIComponent(sym)}?period1=${start}&period2=${nowSec}&interval=${interval}&includePrePost=false`
    const raw = await getRaw(n, url, UA, (t) => chartResult(t) !== null)
    const fetchedAt = new Date().toISOString()
    save({ symbol: sym, kind }, join(`${o.date}`, kind === 'daily' ? 'yahoo-daily' : 'yahoo-5m', `${safeName(sym)}.json.gz`), raw, fetchedAt)
    if (!raw.ok) return
    try {
      const bars = mergeBars(old, barsOf(raw.buf.toString('utf8')))
      writeAtomic(barsFile, JSON.stringify({ symbol: sym, interval, bars }))
    } catch {
      /* the raw file is saved; the merged file will catch up next run */
    }
  }

  const options = async (sym: string): Promise<void> => {
    const s = sym.replace(/-/g, '.')
    const end = new Date(`${o.date}T00:00:00Z`)
    end.setUTCFullYear(end.getUTCFullYear() + 3)
    const to = end.toISOString().slice(0, 10)
    const url = (cls: string): string => `https://api.nasdaq.com/api/quote/${encodeURIComponent(s)}/option-chain?assetclass=${cls}&limit=10000&fromdate=${o.date}&todate=${to}&money=all&type=all`
    let raw = await getRaw(n, url('stocks'), NASDAQ_UA, (t) => isObject(parse(t)))
    if (raw.ok && nasdaqProblem(raw.buf.toString('utf8')) !== null) raw = await getRaw(n, url('etf'), NASDAQ_UA, (t) => isObject(parse(t)))
    const fetchedAt = new Date().toISOString()
    const problem = raw.ok ? nasdaqProblem(raw.buf.toString('utf8')) : null
    save({ symbol: sym, kind: 'options' }, join(o.date, 'options', `${safeName(sym)}.json.gz`), problem === null ? raw : { ok: false, why: problem }, fetchedAt)
  }

  for (const { symbol, options: wantOptions } of symbols) {
    if (wantOptions) await options(symbol)
    await chart(symbol, 'daily')
    await chart(symbol, '5m')
  }
  const fred = await getRaw(n, FRED, { ...UA, Accept: 'text/csv,*/*' }, (t) => /^(observation_date|DATE)\b/i.test(t) && t.includes(','))
  save({ symbol: 'VIXCLS', kind: 'fred' }, join(o.date, 'fred-VIXCLS.csv.gz'), fred, new Date().toISOString())

  const run: ArchiveRun = { date: o.date, startedAt, finishedAt: new Date().toISOString(), items, skipped: o.skipped ?? [] }
  try {
    const index = readIndex(dir, true)
    // A retry keeps the day's earlier saves: an item is replaced only by a save, or a failure by a newer failure.
    const merged = new Map((index.runs[o.date]?.items ?? []).map((i) => [`${i.symbol}/${i.kind}`, i]))
    for (const i of items) if (i.ok || !merged.get(`${i.symbol}/${i.kind}`)?.ok) merged.set(`${i.symbol}/${i.kind}`, i)
    index.runs[o.date] = { ...run, items: [...merged.values()] }
    writeAtomic(join(dir, 'index.json'), JSON.stringify(index))
    const prior = readArchiveState(dir)
    const state: ArchiveState = { lastDate: o.date, attempts: prior.lastDate === o.date ? prior.attempts + 1 : 1, lastAttemptAt: startedAt, complete: !o.partial && items.length > 0 && items.every((i) => i.ok) }
    writeAtomic(join(dir, 'state.json'), JSON.stringify(state))
  } catch {
    /* the files are saved; the next due check will try again */
  }
  return run
}

// --- Text for the Director --------------------------------------------------------------------------------------
function folderBytes(dir: string): number {
  let total = 0
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) total += folderBytes(p)
    else {
      try {
        total += statSync(p).size
      } catch {
        /* skip */
      }
    }
  }
  return total
}

const size = (b: number): string => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`)

export function lastArchiveText(dir: string): string {
  const index = readIndex(dir)
  const dates = Object.keys(index.runs).sort()
  if (dates.length === 0) return 'n/a: no archive run yet. With a Trading 212 key (Settings, Connectors) or archive symbols in your profile, one runs by itself while Jarvis is open, on weekdays from the morning brief time; the key adds your holdings.'
  const run = index.runs[dates[dates.length - 1]]
  const items = isList(run.items) ? run.items : []
  const saved = items.filter((i) => i.ok)
  const failed = items.filter((i) => !i.ok)
  const lines = [`Market archive: last run ${run.date} (started ${run.startedAt}): ${saved.length} saved, ${failed.length} failed.`]
  for (const f of failed) lines.push(`failed ${f.symbol} ${f.kind}: ${f.reason ?? 'n/a'}`)
  const skipped = isList(run.skipped) ? run.skipped : []
  if (skipped.length) lines.push(`not archived: ${skipped.join('; ')}`)
  lines.push(`archive folder size: ${size(folderBytes(dir))}`)
  return lines.join('\n')
}
