// Free sources for the brief (chosen in the data-sources research, 24 Nov 2026): Google News per holding, Finnhub
// company news and earnings dates (free key), SEC EDGAR filings (US), Investegate announcements (London), the Forex
// Factory calendar, Trump's Truth Social posts through the Trump's Truth archive, and StockTwits chatter. All read only,
// no key except Finnhub's. Everything they return is web text: it goes to the brief session marked as data, cut short.
import { finite, getJson, getText, isList, isObject, type GetOptions } from './http.ts'

const BROWSER = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Jarvis', Accept: '*/*' }

export interface Headline { title: string; source: string; at: string; url: string }

/** One line of plain text, capped: everything here came off the web. */
export const clip = (s: string, max = 220): string =>
  decode(s)
    .replace(/<[^>]*>/g, ' ')
    // oxlint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

/** A link from the web, kept only if it is a plain http(s) address with no spaces or control characters, capped. */
export function safeUrl(u: string): string {
  const v = decode(u).trim()
  return /^https?:\/\/[^\s<>"'`]+$/.test(v) && v.length <= 400 ? v : ''
}

function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
}

/** The <item>s of an RSS feed: title, link, date, source. */
export function rssItems(xml: string): { title: string; link: string; at: string; source: string; text: string }[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const tag = (t: string): string => decode(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(m[1])?.[1] ?? '').trim()
    const at = Date.parse(tag('pubDate'))
    return { title: tag('title'), link: tag('link'), at: Number.isNaN(at) ? '' : new Date(at).toISOString(), source: tag('source'), text: tag('description') }
  })
}

/** Google News headlines for a company from the last day (personal, non-commercial use, as its terms allow). */
export async function googleNews(query: string, us: boolean, o: GetOptions = {}, limit = 6): Promise<Headline[]> {
  const ed = us ? 'hl=en-US&gl=US&ceid=US:en' : 'hl=en-GB&gl=GB&ceid=GB:en'
  const xml = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(`${query} when:1d`)}&${ed}`, BROWSER, o)
  return rssItems(xml)
    .slice(0, limit)
    .map((i) => ({ title: clip(i.title.replace(/ - [^-]+$/, '')), source: clip(i.source || i.title.replace(/^.* - /, ''), 60), at: i.at, url: safeUrl(i.link) }))
}

/** Finnhub company news for a US symbol between two dates (free key, 60 calls a minute). */
export async function finnhubNews(key: string, symbol: string, from: string, to: string, o: GetOptions = {}, limit = 6): Promise<Headline[]> {
  const rows = await getJson(`https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(symbol)}&from=${from}&to=${to}&token=${encodeURIComponent(key)}`, { Accept: 'application/json' }, isList, o)
  return rows
    .filter(isObject)
    .filter((r) => typeof r.headline === 'string' && finite(r.datetime))
    .sort((a, b) => (b.datetime as number) - (a.datetime as number))
    .slice(0, limit)
    .map((r) => ({ title: clip(String(r.headline)), source: clip(String(r.source ?? ''), 60), at: new Date((r.datetime as number) * 1000).toISOString(), url: safeUrl(String(r.url ?? '')) }))
}

export interface Earnings { symbol: string; date: string; hour: string; epsEstimate: number | null }
/** Finnhub's US earnings calendar between two dates, for the given symbols. */
export async function finnhubEarnings(key: string, from: string, to: string, symbols: string[], o: GetOptions = {}): Promise<Earnings[]> {
  const body = await getJson(`https://finnhub.io/api/v1/calendar/earnings?from=${from}&to=${to}&token=${encodeURIComponent(key)}`, { Accept: 'application/json' }, isObject, o)
  const list = isList(body.earningsCalendar) ? body.earningsCalendar.filter(isObject) : []
  return list
    .filter((e) => typeof e.symbol === 'string' && symbols.includes(e.symbol))
    .map((e) => ({ symbol: String(e.symbol), date: String(e.date ?? ''), hour: e.hour === 'bmo' ? 'before the open' : e.hour === 'amc' ? 'after the close' : 'time not given', epsEstimate: finite(e.epsEstimate) ? e.epsEstimate : null }))
}

export interface Filing { form: string; date: string; title: string; url: string; /** Set on the latest 10-Q or 10-K when it is older than the window. */ latestPeriodic?: boolean }
let cikCache: Map<string, number> | null = null
// SEC's edge (Akamai) answers 403 on www.sec.gov to any User-Agent that is not "name contact@domain"; a bare name or a
// browser string is refused (data.sec.gov is laxer). This is a generic, non-personal contact on a reserved domain.
const SEC_UA = { 'User-Agent': 'Jarvis-research/1.0 (open-source desktop app; no-reply@example.com)', Accept: 'application/json' }
const PERIODIC = new Set(['10-Q', '10-K', '10-Q/A', '10-K/A'])

/** The filings in a data.sec.gov submissions body since a date (newest first), plus the latest 10-Q or 10-K when it is older. */
export function parseSubmissions(sub: Record<string, unknown>, cik: number, since: string): Filing[] {
  const recent = isObject(sub.filings) && isObject(sub.filings.recent) ? sub.filings.recent : {}
  const col = (k: string): unknown[] => (isList(recent[k]) ? recent[k] : [])
  const forms = col('form'), dates = col('filingDate'), docs = col('primaryDocument'), acc = col('accessionNumber'), desc = col('primaryDocDescription')
  const filing = (i: number): Filing => ({ form: String(forms[i]), date: String(dates[i] ?? ''), title: clip(String(desc[i] ?? ''), 80), url: `https://www.sec.gov/Archives/edgar/data/${cik}/${String(acc[i] ?? '').replace(/-/g, '')}/${String(docs[i] ?? '')}` })
  const out: Filing[] = []
  let periodic: Filing | null = null
  for (let i = 0; i < forms.length; i++) {
    const inWindow = String(dates[i] ?? '') >= since
    if (inWindow && out.length < 8) out.push(filing(i))
    if (!periodic && PERIODIC.has(String(forms[i]))) periodic = filing(i)
    if (!inWindow && periodic) break
  }
  if (periodic && !out.some((f) => f.url === periodic!.url)) out.push({ ...periodic, latestPeriodic: true })
  return out
}

/** Recent SEC filings for a US ticker (8-K, 10-Q, 10-K, Form 4 and so on), through the company-tickers list and data.sec.gov. */
export async function secFilings(ticker: string, since: string, o: GetOptions = {}): Promise<Filing[]> {
  const ua = SEC_UA
  if (!cikCache) {
    const map = await getJson('https://www.sec.gov/files/company_tickers.json', ua, isObject, o)
    cikCache = new Map(Object.values(map).filter(isObject).filter((r) => typeof r.ticker === 'string' && finite(r.cik_str)).map((r) => [String(r.ticker).toUpperCase(), r.cik_str as number]))
  }
  const cik = cikCache.get(ticker.toUpperCase())
  if (!cik) return []
  const sub = await getJson(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, ua, isObject, o)
  return parseSubmissions(sub, cik, since)
}

/** Announcements (RNS and others) on a London company's Investegate page since a date (personal use, as its terms allow). */
export async function investegate(symbol: string, since: string, o: GetOptions = {}): Promise<Headline[]> {
  const html = await getText(`https://www.investegate.co.uk/company/${encodeURIComponent(symbol)}`, BROWSER, o)
  const rows = [...html.matchAll(/<tr>\s*<td>(\d{1,2} \w{3} \d{4})<\/td>\s*<td>([^<]+)<\/td>[\s\S]*?class="announcement-link" href="([^"]+)">([^<]+)<\/a>/g)]
  return rows
    .map((m) => {
      const t = Date.parse(`${m[1]} ${m[2].trim()} GMT`)
      return { title: clip(m[4], 140), source: 'Investegate', at: Number.isNaN(t) ? '' : new Date(t).toISOString(), url: safeUrl(m[3]) }
    })
    .filter((h) => h.at && h.at.slice(0, 10) >= since)
    .slice(0, 8)
}

export interface CalendarEvent { title: string; country: string; at: string; impact: string; forecast: string; previous: string }
/** This week's economic calendar from Forex Factory's free feed: medium and high impact for the given currencies. */
export async function econCalendar(currencies: string[], o: GetOptions = {}, keepLow: RegExp = /FOMC|Fed |Powell|Treasury Sec/i): Promise<CalendarEvent[]> {
  const rows = await getJson('https://nfs.faireconomy.media/ff_calendar_thisweek.json', BROWSER, isList, o)
  return rows
    .filter(isObject)
    .filter((e) => currencies.includes(String(e.country)) && (e.impact === 'High' || e.impact === 'Medium' || keepLow.test(String(e.title ?? ''))))
    .map((e) => ({ title: clip(String(e.title ?? ''), 80), country: String(e.country), at: new Date(String(e.date)).toISOString(), impact: String(e.impact), forecast: clip(String(e.forecast ?? ''), 20), previous: clip(String(e.previous ?? ''), 20) }))
}

/** Donald Trump's Truth Social posts since a time, from the Trump's Truth archive feed (a volunteer archive). */
export async function trumpPosts(since: string, o: GetOptions = {}): Promise<Headline[]> {
  const xml = await getText('https://www.trumpstruth.org/feed', BROWSER, o)
  return rssItems(xml)
    .filter((i) => i.at && i.at >= since)
    .slice(0, 15)
    .map((i) => ({ title: clip(i.title || i.text, 400), source: "Truth Social (via Trump's Truth)", at: i.at, url: safeUrl(i.link) }))
}

export interface Chatter { messages: number; bullish: number; bearish: number; sample: string[] }
/** What StockTwits users are saying about a symbol: the latest 30 posts' tagged sentiment and a few of them. Unofficial and noisy. */
export async function stocktwits(symbol: string, o: GetOptions = {}): Promise<Chatter> {
  const body = await getJson(`https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`, { ...BROWSER, Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36' }, isObject, o)
  const msgs = isList(body.messages) ? body.messages.filter(isObject) : []
  const senti = (m: Record<string, unknown>): string => (isObject(m.entities) && isObject(m.entities.sentiment) ? String(m.entities.sentiment.basic ?? '') : '')
  return {
    messages: msgs.length,
    bullish: msgs.filter((m) => senti(m) === 'Bullish').length,
    bearish: msgs.filter((m) => senti(m) === 'Bearish').length,
    sample: msgs.slice(0, 3).map((m) => clip(String(m.body ?? ''), 160))
  }
}
