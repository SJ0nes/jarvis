// Trading 212, read only: holdings and the account summary. There is no way to place, change or cancel an order
// from here: every call goes through getJson, which only sends GET. Make the key with read permissions only
// (account and portfolio), which is the real guarantee.
// Auth as in an earlier Trading 212 adapter, which a practice account accepted on 2026-11-16: with a
// secret, HTTP Basic of key:secret; without one, the key alone (the older form). The key, the secret and the header
// never appear in an error. Endpoints are from docs.trading212.com (v0, beta); the older /equity/portfolio and
// /equity/account/cash, which that adapter read for real, are the fallback when the newer ones are not there.
import { FetchError, finite, getJson, isList, isObject, type GetOptions } from './http.ts'

export const BASE = { live: 'https://live.trading212.com/api/v0', demo: 'https://demo.trading212.com/api/v0' }

export interface T212Creds { key: string; secret?: string; env: 'live' | 'demo' }

export interface Holding {
  /** Trading 212's own ticker, such as AAPL_US_EQ or ABCDl_EQ. */
  ticker: string
  name: string | null
  isin: string | null
  /** The instrument's currency (GBX for most London shares: pence). */
  currency: string | null
  quantity: number
  averagePrice: number
  currentPrice: number
  /** In the account's currency, when Trading 212 gives it. */
  value: number | null
  profitLoss: number | null
}

export interface AccountSummary {
  currency: string | null
  total: number | null
  cash: number | null
  invested: number | null
  profitLoss: number | null
}

export function authHeader(c: T212Creds): string {
  return c.secret ? `Basic ${Buffer.from(`${c.key}:${c.secret}`).toString('base64')}` : c.key
}

const headers = (c: T212Creds): Record<string, string> => ({ Authorization: authHeader(c), Accept: 'application/json' })
const num = (v: unknown): number | null => (finite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** One position, from the newer /equity/positions shape or the older /equity/portfolio one; null if unreadable. */
export function toHolding(r: unknown): Holding | null {
  if (!isObject(r)) return null
  if (isObject(r.instrument)) {
    const i = r.instrument
    const w = isObject(r.walletImpact) ? r.walletImpact : {}
    if (typeof i.ticker !== 'string' || !finite(r.quantity) || !finite(r.currentPrice)) return null
    return {
      ticker: i.ticker, name: str(i.name), isin: str(i.isin), currency: str(i.currency), quantity: r.quantity,
      averagePrice: num(r.averagePricePaid) ?? 0, currentPrice: r.currentPrice, value: num(w.currentValue), profitLoss: num(w.unrealizedProfitLoss)
    }
  }
  if (typeof r.ticker !== 'string' || !finite(r.quantity) || !finite(r.currentPrice)) return null
  return {
    ticker: r.ticker, name: null, isin: null, currency: null, quantity: r.quantity,
    averagePrice: num(r.averagePrice) ?? 0, currentPrice: r.currentPrice, value: null, profitLoss: num(r.ppl)
  }
}

/** Every holding; records of an unexpected shape are skipped and counted. */
export async function readHoldings(c: T212Creds, o: GetOptions = {}): Promise<{ holdings: Holding[]; skipped: number }> {
  let rows: unknown[]
  try {
    rows = await getJson(`${BASE[c.env]}/equity/positions`, headers(c), isList, o)
  } catch (e) {
    if (!(e instanceof FetchError) || e.code !== 'not_found') throw e
    rows = await getJson(`${BASE[c.env]}/equity/portfolio`, headers(c), isList, o)
  }
  const holdings = rows.map(toHolding).filter((h): h is Holding => h !== null)
  return { holdings, skipped: rows.length - holdings.length }
}

export async function readSummary(c: T212Creds, o: GetOptions = {}): Promise<AccountSummary> {
  try {
    const s = await getJson(`${BASE[c.env]}/equity/account/summary`, headers(c), isObject, o)
    const cash = isObject(s.cash) ? s.cash : {}
    const inv = isObject(s.investments) ? s.investments : {}
    return { currency: str(s.currency), total: num(s.totalValue), cash: num(cash.availableToTrade), invested: num(inv.currentValue), profitLoss: num(inv.unrealizedProfitLoss) }
  } catch (e) {
    if (!(e instanceof FetchError) || e.code !== 'not_found') throw e
    const cash = await getJson(`${BASE[c.env]}/equity/account/cash`, headers(c), isObject, o)
    // The older summary is rate limited to one call per 5 seconds, and info shares it.
    await new Promise((r) => setTimeout(r, 5_200))
    const info = await getJson(`${BASE[c.env]}/equity/account/info`, headers(c), isObject, o).catch(() => ({}) as Record<string, unknown>)
    return { currency: str(info.currencyCode), total: num(cash.total), cash: num(cash.free), invested: num(cash.invested), profitLoss: num(cash.ppl) }
  }
}

/**
 * Yahoo Finance's symbol for a Trading 212 ticker, or null with why: US shares are SYMBOL_US_EQ, London ones
 * SYMBOLl_EQ (ABCDl_EQ is ABCD.L). Other markets are not mapped yet.
 */
export function yahooSymbol(ticker: string): string | null {
  let m = /^([A-Z0-9.]+)_US_EQ$/.exec(ticker)
  if (m) return m[1].replace(/\./g, '-')
  m = /^([A-Z0-9]+)l_EQ$/.exec(ticker)
  if (m) return `${m[1]}.L`
  return null
}
