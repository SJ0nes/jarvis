// Free, keyless market context for the brief: credit spreads (FRED's public CSV), sector moves and market breadth
// (from daily prices of ETFs, the same Yahoo source the pack already uses), earnings dates (Nasdaq's public calendar),
// and the dates of US Fed meetings and key BLS releases. Pure parsers are exported for tests. Read only; anything
// they return is outside text, kept to plain numbers and dates.
import { getJson, getText, isList, isObject, reason, type GetOptions } from './http.ts'
import { clip, type Earnings } from './sources.ts'
import type { Bar } from './technicals.ts'

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36', Accept: '*/*' }

const barDate = (b: Bar): string => new Date(b.t * 1000).toISOString().slice(0, 10)
const round = (x: number, d = 2): number => Math.round(x * 10 ** d) / 10 ** d

// --- Credit spreads ---------------------------------------------------------------------------------------------
export interface Spread { id: string; label: string; date: string; value: number; previous: number | null; previousDate: string | null }

/** The last two real observations of a FRED graph CSV (`observation_date,SERIES`); '.' marks a missing day and is skipped. */
export function parseFredCsv(csv: string): { date: string; value: number }[] {
  return csv
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.split(','))
    .filter((c) => c.length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(c[0].trim()) && /^-?\d+(\.\d+)?$/.test(c[1].trim()))
    .map((c) => ({ date: c[0].trim(), value: Number(c[1]) }))
    .slice(-2)
}

const SPREADS = [
  { id: 'BAMLH0A0HYM2', label: 'US high-yield option-adjusted spread (ICE BofA index)' },
  { id: 'BAMLC0A0CM', label: 'US investment-grade option-adjusted spread (ICE BofA index)' }
]
/** One FRED series' latest value. FRED publishes these with a lag of a day or more, hence the observation date. */
export async function fredSpread(s: { id: string; label: string }, now: Date, o: GetOptions = {}): Promise<Spread> {
  const from = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10)
  const rows = parseFredCsv(await getText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${s.id}&cosd=${from}`, UA, o))
  const last = rows.at(-1)
  if (!last) throw new SpreadError()
  const prev = rows.length > 1 ? rows[0] : null
  return { id: s.id, label: s.label, date: last.date, value: last.value, previous: prev?.value ?? null, previousDate: prev?.date ?? null }
}
class SpreadError extends Error {
  constructor() {
    super('no observations in the last 30 days')
  }
}
export const creditSpreads = async (now: Date, o: GetOptions = {}): Promise<{ spreads: Spread[]; problems: string[] }> => {
  const spreads: Spread[] = []
  const problems: string[] = []
  for (const s of SPREADS) {
    try {
      spreads.push(await fredSpread(s, now, o))
    } catch (e) {
      problems.push(`${s.label} n/a (${e instanceof SpreadError ? e.message : reason(e)})`)
    }
  }
  return { spreads, problems }
}

// --- Sectors and breadth ------------------------------------------------------------------------------------------
export const SECTOR_ETFS: [string, string][] = [
  ['XLK', 'Technology'], ['XLF', 'Financials'], ['XLE', 'Energy'], ['XLV', 'Health care'], ['XLY', 'Consumer discretionary'], ['XLP', 'Consumer staples'],
  ['XLI', 'Industrials'], ['XLB', 'Materials'], ['XLU', 'Utilities'], ['XLRE', 'Real estate'], ['XLC', 'Communication services']
]
export interface SectorMove { symbol: string; sector: string; date: string; pct: number }

/** Last-bar vs previous-bar move of each ETF, strongest first. ETFs with fewer than two bars are left out. */
export function sectorMoves(bars: Record<string, Bar[]>): SectorMove[] {
  const out: SectorMove[] = []
  for (const [symbol, sector] of SECTOR_ETFS) {
    const b = bars[symbol]
    if (!b || b.length < 2) continue
    const last = b[b.length - 1]
    const prev = b[b.length - 2]
    if (prev.c <= 0) continue
    out.push({ symbol, sector, date: barDate(last), pct: round(((last.c - prev.c) / prev.c) * 100) })
  }
  return out.sort((a, b) => b.pct - a.pct)
}

export interface Breadth { date: string; rspSessionPct: number; spySessionPct: number; spreadSession: number; rsp20Pct: number | null; spy20Pct: number | null; spread20: number | null }
const pctOver = (b: Bar[], n: number): number | null => (b.length > n && b[b.length - 1 - n].c > 0 ? ((b[b.length - 1].c - b[b.length - 1 - n].c) / b[b.length - 1 - n].c) * 100 : null)

/** Equal-weight S&P 500 (RSP) against cap-weight (SPY): the gap in the last session and over 20 sessions. A stated proxy for breadth. */
export function breadth(rsp: Bar[], spy: Bar[]): Breadth | null {
  const r1 = pctOver(rsp, 1)
  const s1 = pctOver(spy, 1)
  if (r1 === null || s1 === null) return null
  const r20 = pctOver(rsp, 20)
  const s20 = pctOver(spy, 20)
  return {
    date: barDate(spy[spy.length - 1]), rspSessionPct: round(r1), spySessionPct: round(s1), spreadSession: round(r1 - s1),
    rsp20Pct: r20 === null ? null : round(r20), spy20Pct: s20 === null ? null : round(s20), spread20: r20 === null || s20 === null ? null : round(r20 - s20)
  }
}

// --- Earnings dates (Nasdaq's public calendar) --------------------------------------------------------------------
const num = (s: unknown): number | null => {
  const m = /^\(?\$?(-?[\d,.]+)\)?$/.exec(String(s ?? '').trim())
  if (!m) return null
  const n = Number(m[1].replace(/,/g, ''))
  return Number.isFinite(n) ? (String(s).trim().startsWith('(') ? -n : n) : null
}
/** The companies reporting on one date, keeping only the given symbols (matched ignoring '.' and '-', as BRK.B and BRK-B differ by source). */
export function parseNasdaqEarnings(body: unknown, date: string, symbols: string[]): Earnings[] {
  const rows = isObject(body) && isObject(body.data) && isList(body.data.rows) ? body.data.rows.filter(isObject) : []
  const key = (s: string): string => s.toUpperCase().replace(/[.-]/g, '')
  const want = new Map(symbols.map((s) => [key(s), s]))
  return rows
    .filter((r) => typeof r.symbol === 'string' && want.has(key(r.symbol)))
    .map((r) => ({
      symbol: want.get(key(String(r.symbol)))!, date,
      hour: r.time === 'time-pre-market' ? 'before the open' : r.time === 'time-after-hours' ? 'after the close' : 'time not given',
      epsEstimate: num(r.epsForecast)
    }))
}

/** Earnings dates for the symbols over the next `days` days from Nasdaq's calendar (weekdays only, five calls at a time). */
export async function nasdaqEarnings(from: string, days: number, symbols: string[], o: GetOptions = {}): Promise<Earnings[]> {
  const dates: string[] = []
  for (let i = 0; i <= days; i++) {
    const d = new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000)
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(d.toISOString().slice(0, 10))
  }
  const found: Earnings[] = []
  let failed = 0
  let lastError: unknown = null
  for (let i = 0; i < dates.length; i += 5) {
    await Promise.all(dates.slice(i, i + 5).map(async (d) => {
      try {
        found.push(...parseNasdaqEarnings(await getJson(`https://api.nasdaq.com/api/calendar/earnings?date=${d}`, { ...UA, Accept: 'application/json' }, isObject, o), d, symbols))
      } catch (e) {
        failed++
        lastError = e
      }
    }))
  }
  if (failed === dates.length && lastError) throw lastError
  return found.sort((a, b) => a.date.localeCompare(b.date))
}

// --- Fed meetings and BLS releases (dates, no forecasts) ----------------------------------------------------------
export interface Upcoming { date: string; time: string; title: string; source: string }
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** FOMC meetings of a calendar year from the Fed's calendar page: the decision falls on the last day. Notation votes are skipped. */
export function parseFomc(html: string, year: number): Upcoming[] {
  const start = html.indexOf(`${year} FOMC Meetings`)
  if (start < 0) return []
  const rest = html.slice(start + 10)
  const end = rest.search(/\d{4} FOMC Meetings/)
  const section = end < 0 ? rest : rest.slice(0, end)
  const out: Upcoming[] = []
  for (const m of section.matchAll(/fomc-meeting__month[^>]*><strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>([^<]+)</g)) {
    const month = m[1].trim()
    const days = m[2].trim()
    const range = /^(\d{1,2})-(\d{1,2})(\*?)$/.exec(days)
    const mi = MONTHS.indexOf(month.toLowerCase())
    if (!range || mi < 0) continue // "Apr/May 30-1" style or a notation vote
    const day = Number(range[2])
    out.push({ date: `${year}-${String(mi + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`, time: '', title: `FOMC rate decision${range[3] ? ' with projections' : ''} (meeting ${month} ${range[1]}-${range[2]})`, source: 'Federal Reserve calendar' })
  }
  return out
}

const BLS_WANTED = /^(Employment Situation|Consumer Price Index|Producer Price Index|Job Openings and Labor Turnover Survey|Employment Cost Index|Real Earnings|Productivity and Costs)$/
/** Key BLS releases from its iCalendar feed between two dates (inclusive). Times are US Eastern as published. */
export function parseBlsIcs(ics: string, from: string, to: string): Upcoming[] {
  const out: Upcoming[] = []
  for (const ev of ics.split('BEGIN:VEVENT').slice(1)) {
    const dt = /DTSTART[^:]*:(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/.exec(ev)
    const title = /SUMMARY:(.*)/.exec(ev)?.[1]?.trim() ?? ''
    if (!dt || !BLS_WANTED.test(title)) continue
    const date = `${dt[1]}-${dt[2]}-${dt[3]}`
    if (date < from || date > to) continue
    out.push({ date, time: dt[4] ? `${dt[4]}:${dt[5]} ET` : '', title: clip(title, 60), source: 'BLS release schedule' })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

/** Fed meetings and key BLS releases between two dates. Both sources must fail for this to throw. */
export async function usSchedule(from: string, to: string, o: GetOptions = {}): Promise<{ events: Upcoming[]; problems: string[] }> {
  const events: Upcoming[] = []
  const problems: string[] = []
  try {
    const html = await getText('https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm', UA, o)
    const years = [Number(from.slice(0, 4)), Number(to.slice(0, 4))]
    for (const y of [...new Set(years)]) events.push(...parseFomc(html, y).filter((e) => e.date >= from && e.date <= to))
  } catch (e) {
    problems.push(`Fed meeting dates n/a (${reason(e)})`)
  }
  try {
    events.push(...parseBlsIcs(await getText('https://www.bls.gov/schedule/news_release/bls.ics', UA, o), from, to))
  } catch (e) {
    problems.push(`BLS release dates n/a (${reason(e)})`)
  }
  return { events: events.sort((a, b) => a.date.localeCompare(b.date)), problems }
}

