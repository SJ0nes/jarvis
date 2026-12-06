// Price moves from Yahoo Finance's public chart data (free, no key; the source the yahoo-finance2 package
// reads), fetched directly to keep the package out. Delayed up to 15 minutes. Every move is labelled with
// what it is (the last session against the one before, or trading outside the session since its close), never
// called pre-market unless it is.
import { finite, getJson, isList, isObject, type GetOptions } from './http.ts'

export const CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/'
export const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Jarvis', Accept: 'application/json' }

export interface Move {
  symbol: string
  currency: string | null
  /** The last regular session's close and the one before, with its date (exchange-local). */
  close: number | null
  prevClose: number | null
  sessionDate: string | null
  sessionPct: number | null
  /** The last close against the close five sessions before it (about a week). */
  weekPct: number | null
  /** The session is still trading: the "close" is the latest price so far today. */
  sessionOpen: boolean
  /** A trade since the last close, outside the regular session (after-hours or pre-market), with when and which. */
  extended: { price: number; pct: number; at: string; kind: 'pre-market' | 'after-hours' | 'overnight' } | null
  /** Why a value is missing. */
  note?: string
}

const pct = (a: number, b: number): number => Math.round(((a - b) / b) * 10000) / 100

interface Chart { meta: Record<string, unknown>; timestamp: number[]; close: (number | null)[] }

function chartOf(body: unknown): Chart | null {
  if (!isObject(body) || !isObject(body.chart) || !isList(body.chart.result) || !isObject(body.chart.result[0])) return null
  const r = body.chart.result[0]
  const q = isObject(r.indicators) && isList(r.indicators.quote) && isObject(r.indicators.quote[0]) ? r.indicators.quote[0] : null
  if (!isObject(r.meta)) return null
  return { meta: r.meta, timestamp: isList(r.timestamp) ? (r.timestamp as number[]) : [], close: q && isList(q.close) ? (q.close as (number | null)[]) : [] }
}
const hasChart = (v: unknown): v is Record<string, unknown> => isObject(v) && isObject(v.chart)

function dateIn(ts: number, gmtoffset: number): string {
  return new Date((ts + gmtoffset) * 1000).toISOString().slice(0, 10)
}

/** Daily closes and the latest trade, extended hours included, for one Yahoo symbol. */
export async function readMove(symbol: string, o: GetOptions = {}): Promise<Move> {
  const empty: Move = { symbol, currency: null, close: null, prevClose: null, sessionDate: null, sessionPct: null, weekPct: null, sessionOpen: false, extended: null }
  const enc = encodeURIComponent(symbol)
  const daily = chartOf(await getJson(`${CHART}${enc}?range=10d&interval=1d`, UA, hasChart, o))
  if (!daily) return { ...empty, note: 'n/a (no chart data)' }
  const off = finite(daily.meta.gmtoffset) ? daily.meta.gmtoffset : 0
  const days = daily.timestamp.map((t, i) => ({ t, c: daily.close[i] })).filter((d): d is { t: number; c: number } => finite(d.c))
  const m: Move = { ...empty, currency: typeof daily.meta.currency === 'string' ? daily.meta.currency : null }
  // Yahoo's last daily bar may be today's session still running; regularMarketTime says when it last traded.
  const last = days.at(-1)
  const prev = days.at(-2)
  if (last && prev) {
    m.close = last.c
    m.prevClose = prev.c
    m.sessionDate = dateIn(last.t, off)
    m.sessionPct = pct(last.c, prev.c)
    const weekAgo = days.at(-6)
    if (weekAgo) m.weekPct = pct(last.c, weekAgo.c)
  } else m.note = 'n/a (fewer than two sessions of data)'

  // Trading outside the session since the last close: 5-minute bars with extended hours.
  try {
    const intra = chartOf(await getJson(`${CHART}${enc}?range=2d&interval=5m&includePrePost=true`, UA, hasChart, o))
    const period = intra && isObject(intra.meta.currentTradingPeriod) ? intra.meta.currentTradingPeriod : null
    const regular = period && isObject(period.regular) ? period.regular : null
    const bars = intra ? intra.timestamp.map((t, i) => ({ t, c: intra.close[i] })).filter((d): d is { t: number; c: number } => finite(d.c)) : []
    const lastBar = bars.at(-1)
    const regEnd = regular && finite(regular.end) ? regular.end : null
    const regStart = regular && finite(regular.start) ? regular.start : null
    if (regStart !== null && regEnd !== null) m.sessionOpen = Date.now() / 1000 >= regStart && Date.now() / 1000 < regEnd
    if (lastBar && m.close !== null && !m.sessionOpen && regEnd !== null && regStart !== null && (lastBar.t >= regEnd || lastBar.t < regStart)) {
      const kind = lastBar.t >= regEnd ? 'after-hours' : lastBar.t < regStart && regStart - lastBar.t < 6 * 3600 ? 'pre-market' : 'overnight'
      m.extended = { price: lastBar.c, pct: pct(lastBar.c, m.close), at: new Date(lastBar.t * 1000).toISOString(), kind }
    }
  } catch {
    /* extended hours are a bonus; the session move stands */
  }
  return m
}

/** Market gauges for the brief: index futures trade through the night, so they say how the day may open. */
export const MACRO = [
  { symbol: '^GSPC', label: 'S&P 500' },
  { symbol: '^IXIC', label: 'Nasdaq Composite' },
  { symbol: 'ES=F', label: 'S&P 500 futures' },
  { symbol: 'NQ=F', label: 'Nasdaq 100 futures' },
  { symbol: '^FTSE', label: 'FTSE 100' },
  { symbol: '^STOXX50E', label: 'Euro Stoxx 50' },
  { symbol: '^N225', label: 'Nikkei 225' },
  { symbol: 'GBPUSD=X', label: 'GBP/USD' },
  { symbol: '^VIX', label: 'VIX' },
  { symbol: '^TNX', label: 'US 10-year yield' },
  { symbol: 'CL=F', label: 'WTI oil' },
  { symbol: 'GC=F', label: 'Gold' },
  { symbol: 'BTC-USD', label: 'Bitcoin' }
]

const sign = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`

/** One line per move, every number labelled with what it measures. */
export function moveText(label: string, m: Move, week = false): string {
  if (m.sessionPct === null) return `${label}: ${m.note ?? 'n/a'}`
  const ext = m.extended ? `; ${m.extended.kind} ${sign(m.extended.pct)} since that close (last trade ${m.extended.at.slice(11, 16)} UTC)` : ''
  const price = m.close === null ? 'n/a' : Number(m.close.toPrecision(6))
  const what = m.sessionOpen ? `today so far (${m.sessionDate}, session still open) ${sign(m.sessionPct)} (now ${price}` : `last session ${m.sessionDate} ${sign(m.sessionPct)} (close ${price}`
  const wk = week ? `; over five sessions ${m.weekPct === null ? 'n/a' : sign(m.weekPct)}` : ''
  return `${label}: ${what} ${m.currency ?? ''})${wk}${ext}`
}
