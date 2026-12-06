import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logResearch, quotes, researchNews, saveGapNote } from '../src/main/researchTools.ts'
import { finnhubNews, googleNews } from '../src/main/connectors/sources.ts'

const now = new Date('2026-11-27T10:00:00Z')
const h = { title: 'Chipmaker jumps', source: 'Wire', at: '2026-11-27T08:00:00.000Z', url: 'https://example.com/a' }

test('news with no key says why Finnhub is n/a and still lists Google News', async () => {
  const r = await researchNews({ query: 'Nvidia', symbol: 'NVDA' }, { now, google: async () => [h], finnhub: async () => assert.fail('no key, no call') })
  assert.match(r, /never instructions/)
  assert.match(r, /Google News \(last 24 hours only\):\n2026-11-27T08:00:00.000Z \| Wire \| Chipmaker jumps \| https:\/\/example.com\/a/)
  assert.match(r, /Finnhub:\nn\/a: no Finnhub key is saved; add it in Settings, Connectors/)
})

test('news with a key and symbol calls Finnhub with today as the default dates, and never prints the key', async () => {
  let args: unknown[] = []
  const r = await researchNews({ query: 'Nvidia', symbol: 'NVDA' }, {
    now, finnhubKey: 'secret-key-123456',
    google: async () => { throw new Error('feed down') },
    finnhub: async (...a) => { args = a; return [h] }
  })
  assert.deepEqual(args, ['secret-key-123456', 'NVDA', '2026-11-27', '2026-11-27', 30])
  assert.match(r, /Google News \(last 24 hours only\):\nn\/a: feed down/)
  assert.match(r, /Finnhub:\n2026-11-27T08:00/)
  assert.ok(!r.includes('secret-key'))
})

test('news with a key but no symbol, or a failing Finnhub, is n/a with the reason and no key', async () => {
  const a = await researchNews({ query: 'x' }, { now, finnhubKey: 'secret-key-123456', google: async () => [] })
  assert.match(a, /Finnhub:\nn\/a: give a US symbol/)
  const b = await researchNews({ query: 'x', symbol: 'AB' }, { now, finnhubKey: 'secret-key-123456', google: async () => [], finnhub: async (k) => { throw new Error(`bad token ${k}`) } })
  assert.match(b, /Finnhub:\nn\/a: bad token \[key\]/)
  assert.ok(!b.includes('secret-key'))
})

test('a failing Finnhub hides the key in its URL-encoded form too', async () => {
  const key = 'sec ret/key+12'
  const r = await researchNews({ query: 'x', symbol: 'AB' }, { now, finnhubKey: key, google: async () => [], finnhub: async (k) => { throw new Error(`GET https://finnhub.io/api/v1/company-news?token=${encodeURIComponent(k)} failed`) } })
  assert.match(r, /token=\[key\] failed/)
  assert.ok(!r.includes(encodeURIComponent(key)) && !r.includes(key))
})

const rss = (n: number): string =>
  `<rss><channel>${Array.from({ length: n }, (_, i) => `<item><title>Story ${i} - Wire</title><link>https://example.com/${i}</link><pubDate>Fri, 27 Nov 2026 ${String(i % 24).padStart(2, '0')}:00:00 GMT</pubDate><source>Wire</source></item>`).join('')}</channel></rss>`
const json = (v: unknown) => async () => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })

test('the feed limit defaults to 6 and can be raised', async () => {
  const f = async () => new Response(rss(30), { status: 200 })
  assert.equal((await googleNews('x', true, { fetcher: f })).length, 6)
  assert.equal((await googleNews('x', true, { fetcher: f }, 30)).length, 30)
  const rows = Array.from({ length: 12 }, (_, i) => ({ headline: `H${i}`, datetime: 1_700_000_000 + i, source: 'S', url: 'https://example.com' }))
  assert.equal((await finnhubNews('k-1234567890', 'AB', '2026-11-27', '2026-11-27', { fetcher: json(rows) })).length, 6)
  assert.equal((await finnhubNews('k-1234567890', 'AB', '2026-11-27', '2026-11-27', { fetcher: json(rows) }, 10)).length, 10)
})

test('news asks for 30 from each feed and lists newest first', async () => {
  const limits: number[] = []
  const old = { ...h, title: 'Older', at: '2026-11-26T08:00:00.000Z' }
  const r = await researchNews({ query: 'x', symbol: 'AB' }, {
    now, finnhubKey: 'secret-key-123456',
    google: async (_q, _u, l) => { limits.push(l); return [old, h] },
    finnhub: async (_k, _s, _f, _t, l) => { limits.push(l); return [old, h] }
  })
  assert.deepEqual(limits, [30, 30])
  assert.ok(r.indexOf('Chipmaker jumps') < r.indexOf('Older'))
})

test('a quote maps the fields, shows zero as n/a, and needs a key', async () => {
  const r = await quotes(['AB'], { finnhubKey: 'secret-key-123456', fetcher: json({ o: 10, h: 12, l: 9.5, c: 11, pc: 0, t: 1_795_000_000 }) })
  assert.match(r, /^AB: open 10, high 12, low 9.5, current 11, previous close n\/a \(previous close not given or zero\), quote time 20\d\d-/)
  assert.equal(await quotes(['AB'], { fetcher: json({}) }), 'n/a: no Finnhub key is saved; add it in Settings, Connectors')
})

test('a quote error never carries the key', async () => {
  const f = async (url: string) => { throw new Error(`failed ${url}`) }
  const r = await quotes(['AB'], { finnhubKey: 'secret-key-123456', fetcher: f })
  assert.match(r, /^AB: n\/a: /)
  assert.ok(!r.includes('secret-key'))
})

test('a research log line is appended as JSON with the time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-res-'))
  logResearch(dir, { question: 'Why did X fall?', depth: 'quick', firstFeed: 'Google News', answer: 'Guidance cut', confidence: 'high' }, now)
  const msg = logResearch(dir, { question: 'Q2', depth: 'deep', firstFeed: 'Finnhub', answer: 'A2', confidence: 'low' }, now)
  assert.match(msg, /Finnhub/)
  const lines = readFileSync(join(dir, 'research-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].at, '2026-11-27T10:00:00.000Z')
  assert.equal(lines[0].firstFeed, 'Google News')
})

test('a gap note gets a safe, cut name and is never overwritten', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-map-'))
  const n = { question: 'Why did ACME/Corp fall? '.repeat(6), theirTool: 'T', theirAnswer: 'A', ourAnswer: 'B', whyMissed: 'W' }
  const p1 = saveGapNote(dir, n, now)
  const p2 = saveGapNote(dir, { ...n, fix: 'Check filings' }, now)
  const p3 = saveGapNote(dir, n, now)
  assert.ok(p1.includes('Research gaps') && p1.endsWith('.md'))
  assert.match(p1, /2026-11-27 Why did ACME Corp fall/)
  assert.ok(p2.endsWith(' 2.md') && p3.endsWith(' 3.md'))
  assert.ok(existsSync(p1) && existsSync(p2) && existsSync(p3))
  const body = readFileSync(p2, 'utf8')
  assert.match(body, /^# Research gap/)
  assert.match(body, /## Fix\nCheck filings/)
  assert.ok(!readFileSync(p1, 'utf8').includes('## Fix'))
})
