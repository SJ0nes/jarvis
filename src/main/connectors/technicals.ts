// Chart reading, done by code: a year of daily bars from Yahoo, the indicators worked out here (RSI, moving averages,
// MACD, recent highs and lows, volume against its average, the opening gap), and a candlestick chart drawn to a PNG
// for the brief session to look at. The numbers always come from here, never from the session reading pixels.
import { deflateSync } from 'node:zlib'
import { finite, getJson, isList, isObject, type GetOptions } from './http.ts'

export interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Jarvis', Accept: 'application/json' }

/** About a year of daily bars for a Yahoo symbol, oldest first; bars with a missing value are left out. */
export async function dailyBars(symbol: string, o: GetOptions = {}): Promise<Bar[]> {
  const body = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1d`, UA, isObject, o)
  const r = isObject(body.chart) && isList(body.chart.result) && isObject(body.chart.result[0]) ? body.chart.result[0] : null
  const q = r && isObject(r.indicators) && isList(r.indicators.quote) && isObject(r.indicators.quote[0]) ? r.indicators.quote[0] : null
  if (!r || !q || !isList(r.timestamp)) return []
  const col = (k: string): unknown[] => (isList(q[k]) ? q[k] : [])
  const [op, hi, lo, cl, vo] = ['open', 'high', 'low', 'close', 'volume'].map(col)
  return r.timestamp
    .map((t, i) => ({ t: Number(t), o: op[i], h: hi[i], l: lo[i], c: cl[i], v: vo[i] ?? 0 }))
    .filter((b): b is Bar => finite(b.o) && finite(b.h) && finite(b.l) && finite(b.c) && finite(b.v))
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length
export function sma(c: number[], n: number): number | null {
  return c.length >= n ? mean(c.slice(-n)) : null
}
function ema(c: number[], n: number): number[] {
  const k = 2 / (n + 1)
  const out: number[] = []
  c.forEach((x, i) => out.push(i === 0 ? x : x * k + out[i - 1] * (1 - k)))
  return out
}
/** Wilder's 14-day RSI. */
export function rsi(c: number[], n = 14): number | null {
  if (c.length <= n) return null
  let gain = 0
  let loss = 0
  for (let i = 1; i <= n; i++) {
    const d = c[i] - c[i - 1]
    if (d > 0) gain += d
    else loss -= d
  }
  gain /= n
  loss /= n
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1]
    gain = (gain * (n - 1) + Math.max(d, 0)) / n
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
}

export interface Technicals {
  last: number
  rsi14: number | null
  sma20: number | null
  sma50: number | null
  sma200: number | null
  /** MACD line, signal line and their gap (12, 26, 9). */
  macd: { line: number; signal: number; hist: number } | null
  /** The lowest low and highest high of the last 20 sessions: nearest support and resistance. */
  low20: number | null
  high20: number | null
  high52w: number
  low52w: number
  /** The last session's volume against its 20-day average (1.0 = normal). */
  volumeRatio: number | null
  /** The last session's open against the close before it, in %. */
  gapPct: number | null
}

const r2 = (n: number | null): number | null => (n === null ? null : Math.round(n * 100) / 100)

export function technicals(bars: Bar[]): Technicals | null {
  if (bars.length < 2) return null
  const c = bars.map((b) => b.c)
  const last20 = bars.slice(-21, -1)
  const e12 = ema(c, 12)
  const e26 = ema(c, 26)
  const line = c.map((_, i) => e12[i] - e26[i])
  const signal = ema(line.slice(25), 9)
  const lastBar = bars[bars.length - 1]
  const prev = bars[bars.length - 2]
  const avgVol = last20.length ? mean(last20.map((b) => b.v)) : 0
  return {
    last: r2(lastBar.c)!,
    rsi14: r2(rsi(c)),
    sma20: r2(sma(c, 20)),
    sma50: r2(sma(c, 50)),
    sma200: r2(sma(c, 200)),
    macd: c.length >= 35 ? { line: r2(line.at(-1)!)!, signal: r2(signal.at(-1)!)!, hist: r2(line.at(-1)! - signal.at(-1)!)! } : null,
    low20: last20.length ? r2(Math.min(...last20.map((b) => b.l))) : null,
    high20: last20.length ? r2(Math.max(...last20.map((b) => b.h))) : null,
    high52w: r2(Math.max(...bars.map((b) => b.h)))!,
    low52w: r2(Math.min(...bars.map((b) => b.l)))!,
    volumeRatio: avgVol > 0 ? r2(lastBar.v / avgVol) : null,
    gapPct: r2(((lastBar.o - prev.c) / prev.c) * 100)
  }
}

export function technicalsText(t: Technicals): string {
  const n = (x: number | null): string => (x === null ? 'n/a' : String(x))
  const vs = (ma: number | null): string => (ma === null ? 'n/a' : `${ma} (price ${t.last >= ma ? 'above' : 'below'})`)
  return `RSI(14) ${n(t.rsi14)}; 20-day average ${vs(t.sma20)}; 50-day ${vs(t.sma50)}; 200-day ${vs(t.sma200)}; MACD ${t.macd ? `${t.macd.line} vs signal ${t.macd.signal} (${t.macd.hist >= 0 ? 'above' : 'below'})` : 'n/a'}; 20-session low ${n(t.low20)} and high ${n(t.high20)}; 52-week range ${t.low52w} to ${t.high52w}; volume ${t.volumeRatio === null ? 'n/a' : `${t.volumeRatio}x its 20-day average`}; last open gap ${t.gapPct === null ? 'n/a' : `${t.gapPct}%`}`
}

// A small PNG writer: enough to draw candles and lines, with no image library.
const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(b: Buffer): number {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function png(w: number, h: number, rgb: Uint8Array): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    Buffer.from(rgb.buffer, rgb.byteOffset + y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/**
 * A candlestick chart of the last `days` sessions with the 20- and 50-day averages (blue, orange) and volume bars,
 * as PNG bytes. Green candles closed up, red down.
 */
export function candleChart(bars: Bar[], days = 90, w = 900, h = 500): Buffer {
  const img = new Uint8Array(w * h * 3).fill(255)
  const px = (x: number, y: number, [r, g, b]: number[]): void => {
    if (x < 0 || y < 0 || x >= w || y >= h) return
    const i = (Math.round(y) * w + Math.round(x)) * 3
    img[i] = r
    img[i + 1] = g
    img[i + 2] = b
  }
  const vline = (x: number, y0: number, y1: number, col: number[]): void => {
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) px(x, y, col)
  }
  const line = (x0: number, y0: number, x1: number, y1: number, col: number[]): void => {
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1)
    for (let i = 0; i <= n; i++) px(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, col)
  }
  const shown = bars.slice(-days)
  const all = bars.map((b) => b.c)
  const offset = bars.length - shown.length
  const avg = (n: number, i: number): number | null => (i + 1 >= n ? mean(all.slice(i + 1 - n, i + 1)) : null)
  const top = 10, priceH = Math.round(h * 0.72), volTop = priceH + 20, volH = h - volTop - 10, left = 10, right = w - 10
  const lo = Math.min(...shown.map((b) => b.l))
  const hi = Math.max(...shown.map((b) => b.h))
  const y = (p: number): number => top + ((hi - p) / (hi - lo || 1)) * (priceH - top)
  const step = (right - left) / shown.length
  const maxV = Math.max(...shown.map((b) => b.v), 1)
  // Light grid at four price levels.
  for (let g = 0; g <= 4; g++) for (let x = left; x < right; x += 3) px(x, top + ((priceH - top) * g) / 4, [225, 225, 225])
  shown.forEach((b, i) => {
    const cx = left + step * (i + 0.5)
    const col = b.c >= b.o ? [22, 150, 70] : [210, 45, 45]
    vline(cx, y(b.h), y(b.l), col)
    const half = Math.max(1, Math.floor(step * 0.35))
    for (let dx = -half; dx <= half; dx++) vline(cx + dx, y(b.o), y(b.c), col)
    const vh = (b.v / maxV) * volH
    for (let dx = -half; dx <= half; dx++) vline(cx + dx, volTop + volH, volTop + volH - vh, b.c >= b.o ? [150, 210, 170] : [235, 160, 160])
  })
  for (const [n, col] of [[20, [40, 100, 220]], [50, [240, 140, 20]]] as [number, number[]][]) {
    let prev: [number, number] | null = null
    shown.forEach((_, i) => {
      const v = avg(n, offset + i)
      if (v === null) return
      const pt: [number, number] = [left + step * (i + 0.5), y(Math.min(hi, Math.max(lo, v)))]
      if (prev) line(prev[0], prev[1], pt[0], pt[1], col)
      prev = pt
    })
  }
  return png(w, h, img)
}
