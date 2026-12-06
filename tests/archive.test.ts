import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { archiveDir, archiveSymbols, dueArchive, lastArchiveText, readArchiveState, runArchive, type ArchiveState } from '../src/main/archive.ts'

const NOW = new Date('2026-11-30T09:00:00Z')
const NOW_SEC = Math.floor(NOW.getTime() / 1000)
const T0 = Date.UTC(2026, 10, 27, 14, 30) / 1000

const chart = (rows: (number | null)[][]) => ({
  chart: { result: [{ meta: { symbol: 'X' }, timestamp: rows.map((r) => r[0]), indicators: { quote: [{ open: rows.map((r) => r[1]), high: rows.map((r) => r[2]), low: rows.map((r) => r[3]), close: rows.map((r) => r[4]), volume: rows.map((r) => r[5]) }] } }], error: null }
})
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status })
const chain = { status: { rCode: 200, bCodeMessage: null }, data: { table: { rows: [{ strike: '100' }] } } }
const CSV = 'observation_date,VIXCLS\n2026-11-26,16.1\n2026-11-27,.\n'

const FIVE_1 = [[T0, 1, 2, 0.5, 1.5, 10], [T0 + 300, 1.5, 2, 1, 1.2, 20], [T0 + 600, 1.2, 1.3, 1, null, 5]]
const FIVE_2 = [[T0 + 300, 1.5, 2, 1, 1.25, 21], [T0 + 600, 1.2, 1.3, 1, 1.1, 5], [T0 + 900, 1.1, 1.2, 1, 1.15, 7]]

type Handler = (url: string, n: number) => Response | Promise<Response>
const rig = (h: Handler) => {
  const calls: string[] = []
  const sleeps: number[] = []
  const fetcher = async (url: string): Promise<Response> => {
    calls.push(url)
    return h(url, calls.length)
  }
  return { calls, sleeps, fetcher, sleep: async (ms: number) => void sleeps.push(ms) }
}
const normal = (five: (number | null)[][] = FIVE_1): Handler => (url) =>
  url.includes('nasdaq') ? json(chain) : url.includes('fred') ? new Response(CSV) : url.includes('interval=1d') ? json(chart([[T0 - 86400, 1, 2, 1, 2, 100], [T0, 2, 3, 2, 3, 100]])) : json(chart(five))

const tmp = (): string => mkdtempSync(join(tmpdir(), 'archive-'))
const opts = (r: ReturnType<typeof rig>, extra: object = {}) => ({ now: NOW, date: '2026-11-30', fetcher: r.fetcher, sleep: r.sleep, ...extra })
const read = (file: string): string => gunzipSync(readFileSync(file)).toString('utf8')

test('a full run saves every file, the merged bars, the index and the state', async () => {
  const dir = tmp()
  try {
    const r = rig(normal())
    const run = await runArchive(dir, [{ symbol: 'BRK-B', options: true }, { symbol: 'VOD.L', options: false }], opts(r, { skipped: ['X: no symbol'] }))
    assert.equal(run.items.length, 6)
    assert.ok(run.items.every((i) => i.ok && i.file && (i.bytes ?? 0) > 0))
    assert.deepEqual(run.items.map((i) => `${i.symbol}:${i.kind}`), ['BRK-B:options', 'BRK-B:daily', 'BRK-B:5m', 'VOD.L:daily', 'VOD.L:5m', 'VIXCLS:fred'])
    for (const rel of ['options/BRK-B.json.gz', 'yahoo-daily/BRK-B.json.gz', 'yahoo-5m/VOD.L.json.gz']) assert.ok(existsSync(join(dir, '2026-11-30', rel)), rel)
    assert.equal(read(join(dir, '2026-11-30', 'fred-VIXCLS.csv.gz')), CSV)
    assert.equal(read(join(dir, '2026-11-30', 'options', 'BRK-B.json.gz')), JSON.stringify(chain))
    assert.match(r.calls[0], /api\.nasdaq\.com\/api\/quote\/BRK\.B\/option-chain\?assetclass=stocks&limit=10000&fromdate=2026-11-30&todate=2029-11-30&money=all&type=all/)
    const bars = JSON.parse(readFileSync(join(dir, 'bars', '5m', 'BRK-B.json'), 'utf8'))
    assert.equal(bars.interval, '5m')
    assert.equal(bars.symbol, 'BRK-B')
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.equal(index.runs['2026-11-30'].items.length, 6)
    assert.deepEqual(index.runs['2026-11-30'].skipped, ['X: no symbol'])
    assert.deepEqual(readArchiveState(dir), { lastDate: '2026-11-30', attempts: 1, lastAttemptAt: NOW.toISOString(), complete: true })
    assert.ok(!existsSync(join(dir, 'index.json.tmp')))
    assert.equal(r.sleeps.filter((s) => s === 1500).length, 5)
    assert.match(r.calls[1], new RegExp(`period1=${NOW_SEC - 5 * 365 * 86400}&period2=${NOW_SEC}&interval=1d`))
    assert.match(r.calls[2], new RegExp(`period1=${NOW_SEC - 59 * 86400}&period2=${NOW_SEC}&interval=5m&includePrePost=false`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a SPY stocks reply with rCode 400 falls back to etf', async () => {
  const dir = tmp()
  try {
    const bad = { status: { rCode: 400, bCodeMessage: [{ code: 1, errorMessage: 'Symbol not found' }] }, data: null }
    const r = rig((url, n) => (url.includes('assetclass=stocks') ? json(bad) : normal()(url, n)))
    const run = await runArchive(dir, [{ symbol: 'SPY', options: true }], opts(r))
    assert.equal(run.items[0].ok, true)
    assert.ok(r.calls[0].includes('assetclass=stocks') && r.calls[1].includes('assetclass=etf'))
    assert.equal(read(join(dir, '2026-11-30', 'options', 'SPY.json.gz')), JSON.stringify(chain))
    // both fail: the body's own error text is the reason
    const r2 = rig((url, n) => (url.includes('nasdaq') ? json(bad) : normal()(url, n)))
    const run2 = await runArchive(dir, [{ symbol: 'SPY', options: true }], opts(r2, { date: '2026-12-01' }))
    assert.equal(run2.items[0].ok, false)
    assert.equal(run2.items[0].reason, 'Symbol not found')
    assert.equal(run2.items.length, 4)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a failing request is retried once, then recorded with its reason, and the run goes on', async () => {
  const dir = tmp()
  try {
    let fails = 0
    const r = rig((url, n) => {
      if (url.includes('interval=1d')) {
        fails++
        return json({ error: 'x' }, 503)
      }
      return normal()(url, n)
    })
    const run = await runArchive(dir, [{ symbol: 'AAA', options: false }], opts(r, { retryMs: 7 }))
    assert.equal(fails, 2)
    assert.ok(r.sleeps.includes(7))
    const daily = run.items.find((i) => i.kind === 'daily')
    assert.equal(daily?.ok, false)
    assert.equal(daily?.reason, 'it answered 503')
    assert.ok(run.items.find((i) => i.kind === '5m')?.ok)
    assert.ok(run.items.find((i) => i.kind === 'fred')?.ok)
    // a network error and a bad body are retried too
    let k = 0
    const r2 = rig((url, n) => {
      if (url.includes('fred')) {
        k++
        if (k === 1) throw new Error('boom')
        return new Response('not a csv')
      }
      return normal()(url, n)
    })
    const run2 = await runArchive(dir, [], opts(r2, { date: '2026-12-01' }))
    assert.equal(k, 2)
    assert.equal(run2.items[0].reason, 'its answer was not in the expected shape')
    assert.equal(readArchiveState(dir).complete, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the 5m merge keeps no duplicates across two runs and the second window starts from the stored bars', async () => {
  const dir = tmp()
  try {
    await runArchive(dir, [{ symbol: 'AAA', options: false }], opts(rig(normal(FIVE_1))))
    const first = JSON.parse(readFileSync(join(dir, 'bars', '5m', 'AAA.json'), 'utf8')).bars
    assert.equal(first.length, 2) // the bar with a null close was skipped
    const r = rig(normal(FIVE_2))
    await runArchive(dir, [{ symbol: 'AAA', options: false }], opts(r, { date: '2026-12-01' }))
    const bars = JSON.parse(readFileSync(join(dir, 'bars', '5m', 'AAA.json'), 'utf8')).bars
    assert.deepEqual(bars.map((b: number[]) => b[0]), [T0, T0 + 300, T0 + 600, T0 + 900])
    assert.equal(bars[1][4], 1.25) // the newer bar replaced the older one
    assert.equal(bars[2][4], 1.1)
    const five = r.calls.find((u) => u.includes('interval=5m')) as string
    assert.match(five, new RegExp(`period1=${T0 + 300 - 86400}&`))
    const daily = r.calls.find((u) => u.includes('interval=1d')) as string
    assert.match(daily, new RegExp(`period1=${T0 - 10 * 86400}&`))
    assert.equal(readArchiveState(dir).attempts, 1) // a new date resets it
    const again = await runArchive(dir, [], opts(rig(normal()), { date: '2026-12-01' }))
    assert.equal(again.date, '2026-12-01')
    assert.equal(readArchiveState(dir).attempts, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable state file reads as empty and is replaced by a valid one', async () => {
  const dir = tmp()
  try {
    writeFileSync(join(dir, 'state.json'), '{nope')
    assert.deepEqual(readArchiveState(dir), { lastDate: null, attempts: 0, lastAttemptAt: null, complete: false })
    await runArchive(dir, [], opts(rig(normal())))
    assert.equal(readArchiveState(dir).lastDate, '2026-11-30')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archiveSymbols maps tickers, adds SPY and QQQ once, and skips what it cannot map', () => {
  const r = archiveSymbols(['AAPL_US_EQ', 'BRKB_US_EQ', 'VODl_EQ', 'SPY_US_EQ', 'WEIRD'])
  assert.deepEqual(r.symbols, [
    { symbol: 'AAPL', options: true },
    { symbol: 'BRKB', options: true },
    { symbol: 'VOD.L', options: false },
    { symbol: 'SPY', options: true },
    { symbol: 'QQQ', options: true }
  ])
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0], /^WEIRD: /)
  assert.deepEqual(archiveSymbols([]).symbols.map((s) => s.symbol), ['SPY', 'QQQ'])
  assert.equal(archiveSymbols(['BRK.B_US_EQ']).symbols[0].symbol, 'BRK-B')
})

test('archiveSymbols adds the extra symbols: cleaned, BTC as crypto, de-duplicated, bad ones skipped with a reason', () => {
  const r = archiveSymbols(['AAPL_US_EQ', 'VODl_EQ'], [' zzz ', 'abc.b', 'ABC-B', 'btc', 'BTC-USD', 'aapl', 'spy', 'QQQ', 'vod.l', 'BAD$', 'ABCDEFGHIJKLM', 42, ''])
  assert.deepEqual(r.symbols, [
    { symbol: 'AAPL', options: true },
    { symbol: 'VOD.L', options: false },
    { symbol: 'SPY', options: true },
    { symbol: 'QQQ', options: true },
    { symbol: 'ZZZ', options: true },
    { symbol: 'ABC-B', options: true },
    { symbol: 'BTC-USD', options: false }
  ])
  assert.deepEqual(r.skipped, [
    'BTC-USD: no option chain (crypto)',
    'BAD$: not a symbol that can be archived',
    'ABCDEFGHIJKLM: longer than 12 characters',
    '42: not text',
    '"": not a symbol that can be archived'
  ])
  for (const none of [undefined, null, 'ZZZ', { 0: 'ZZZ' }, 7]) assert.deepEqual(archiveSymbols([], none), archiveSymbols([]))
})

test('one symbol whose chain and bars all fail is recorded with reasons; the others are still saved', async () => {
  const dir = tmp()
  try {
    const r = rig((url, n) => (url.includes('ZZZ') ? json({}, 404) : normal()(url, n)))
    const run = await runArchive(dir, archiveSymbols([], ['ZZZ', 'BTC']).symbols, opts(r))
    const failed = run.items.filter((i) => !i.ok)
    assert.deepEqual(failed.map((i) => `${i.symbol}:${i.kind}:${i.reason}`), ['ZZZ:options:it answered 404', 'ZZZ:daily:it answered 404', 'ZZZ:5m:it answered 404'])
    assert.deepEqual(run.items.filter((i) => i.ok).map((i) => `${i.symbol}:${i.kind}`), ['SPY:options', 'SPY:daily', 'SPY:5m', 'QQQ:options', 'QQQ:daily', 'QQQ:5m', 'BTC-USD:daily', 'BTC-USD:5m', 'VIXCLS:fred'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dueArchive: weekend, before the time, catch-up, retry after 60 minutes, 3-attempt cap, bad time', () => {
  const s = { time: '09:00', timeZone: 'Europe/London' }
  const none: ArchiveState = { lastDate: null, attempts: 0, lastAttemptAt: null, complete: false }
  assert.equal(dueArchive(new Date('2026-11-28T10:00:00Z'), s, none), null) // Saturday
  assert.equal(dueArchive(new Date('2026-11-29T10:00:00Z'), s, none), null) // Sunday
  assert.equal(dueArchive(new Date('2026-11-30T08:59:00Z'), s, none), null) // before the time
  assert.equal(dueArchive(new Date('2026-11-30T09:00:00Z'), s, none), '2026-11-30')
  assert.equal(dueArchive(new Date('2026-11-30T17:30:00Z'), s, { ...none, lastDate: '2026-11-27', attempts: 1, complete: true }), '2026-11-30') // catch-up
  const done: ArchiveState = { lastDate: '2026-11-30', attempts: 1, lastAttemptAt: '2026-11-30T09:00:00Z', complete: true }
  assert.equal(dueArchive(new Date('2026-11-30T15:00:00Z'), s, done), null)
  const failed: ArchiveState = { ...done, complete: false }
  assert.equal(dueArchive(new Date('2026-11-30T09:59:00Z'), s, failed), null)
  assert.equal(dueArchive(new Date('2026-11-30T10:00:00Z'), s, failed), '2026-11-30')
  assert.equal(dueArchive(new Date('2026-11-30T12:00:00Z'), s, { ...failed, attempts: 3 }), null)
  assert.equal(dueArchive(new Date('2026-11-30T12:00:00Z'), s, { ...failed, attempts: 2 }), '2026-11-30')
  assert.equal(dueArchive(new Date('2026-12-01T09:00:00Z'), s, { ...failed, attempts: 3 }), '2026-12-01') // a new day starts over
  assert.equal(dueArchive(new Date('2026-11-30T12:00:00Z'), { ...s, time: '9am' }, none), null)
  assert.equal(dueArchive(new Date('2026-11-30T12:00:00Z'), { ...s, time: '24:00' }, none), null)
})

test('lastArchiveText: no run yet, then saved counts, failures with reasons, skipped and size', async () => {
  const dir = tmp()
  try {
    const none = lastArchiveText(dir)
    assert.match(none, /^n\/a: no archive run yet\./)
    assert.match(none, /With a Trading 212 key \(Settings, Connectors\) or archive symbols in your profile, one runs by itself while Jarvis is open, on weekdays from the morning brief time/)
    assert.match(none, /the key adds your holdings/)
    const r = rig((url, n) => (url.includes('fred') ? json({}, 500) : normal()(url, n)))
    await runArchive(dir, [{ symbol: 'AAA', options: false }], opts(r, { skipped: ['WEIRD: no Yahoo symbol known for this ticker'] }))
    const text = lastArchiveText(dir)
    assert.match(text, /last run 2026-11-30/)
    assert.match(text, /2 saved, 1 failed/)
    assert.match(text, /failed VIXCLS fred: it answered 500/)
    assert.match(text, /not archived: WEIRD: no Yahoo symbol/)
    assert.match(text, /archive folder size: \d+ (KB|MB)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archiveDir joins market-archive', () => {
  assert.equal(archiveDir(join('a', 'b')), join('a', 'b', 'market-archive'))
})

test('a retry keeps the earlier saves in the index; a day is complete only when every item saved and the list was whole', async () => {
  const dir = tmp()
  try {
    const sym = [{ symbol: 'SPY', options: true }]
    // First try: Nasdaq refuses, the bars and FRED save.
    const down = rig((url, n) => (url.includes('nasdaq') ? json({}, 503) : normal()(url, n)))
    await runArchive(dir, sym, opts(down, { retryMs: 7 }))
    assert.equal(readArchiveState(dir).complete, false)
    // Retry: Nasdaq answers, FRED now fails; the earlier FRED save stays in the index.
    const later = rig((url, n) => (url.includes('fred') ? json({}, 503) : normal()(url, n)))
    await runArchive(dir, sym, opts(later, { retryMs: 7 }))
    const items = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).runs['2026-11-30'].items as { symbol: string; kind: string; ok: boolean }[]
    assert.deepEqual(items.map((i) => `${i.symbol}:${i.kind}:${i.ok}`).sort(), ['SPY:5m:true', 'SPY:daily:true', 'SPY:options:true', 'VIXCLS:fred:true'])
    assert.equal(readArchiveState(dir).attempts, 2)
    // Every item saved, but the holdings could not be read: not complete, so it is retried.
    await runArchive(dir, sym, opts(rig(normal()), { date: '2026-12-01', partial: true }))
    assert.equal(readArchiveState(dir).complete, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
