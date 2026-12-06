import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendProposals, batches, CALL_OVERHEAD_TOKENS, createDeepReview, digestText, estimate, parseSpan, readLedger, runDeep, SYNTH_CAP_CHARS, type Ask, type DeepOptions
} from '../src/main/deepReview.ts'
import type { SessionDigest } from '../src/main/reviewTypes.ts'

process.env.TZ = 'UTC'

const T = Date.parse('2026-12-04T10:00:00Z')
const NOW = Date.parse('2026-12-05T09:00:00Z')

function digests(): SessionDigest[] {
  return [
    {
      key: 'S1', src: 'director', sids: ['sid-1'], t0: T, t1: T + 3_600_000, tokens: 50_000, problem: null,
      events: [
        { id: 'S1-E1', kind: 'reread', t: T, quote: 'Read core.ts 5 times in one turn', detail: 'Read src/main/core.ts 5 times', tokens: 4000 },
        { id: 'S1-E2', kind: 'tool-error', t: T + 60_000, quote: 'ENOENT no such file', detail: 'Bash failed', tokens: 1000, minutes: 2 }
      ]
    },
    {
      key: 'S2', src: 'lead:alpha', sids: ['sid-2'], t0: T, t1: T + 7_200_000, tokens: 30_000, problem: null,
      events: [{ id: 'S2-E1', kind: 'compaction', t: T + 120_000, quote: 'context was compacted at 180k', detail: 'compaction', tokens: 9000 }, { id: 'S2-E2', kind: 'idle', t: T + 180_000, quote: 'nothing happened for 40 min', detail: 'idle gap' }]
    }
  ]
}

const HAIKU = JSON.stringify({
  findings: [
    { event: 'S1-E1', cause: 'No notes of the file', quote: 'Read core.ts 5 times', improvement: 'Keep a summary' },
    { event: 'S2-E1', cause: 'Long context', quote: 'compacted at 180k', improvement: 'Hand off earlier' },
    { event: 'S1-E2', cause: 'made up', quote: 'this text was never shown', improvement: 'n/a' },
    { event: 'S1-E2', cause: 'borrowed', quote: 'Read core.ts 5 times', improvement: 'quote is from another event' },
    { event: 'S2-E2', cause: 'too short', quote: 'idle', improvement: 'a short quote proves nothing' },
    { event: 'S9-E9', cause: 'unknown id', quote: 'ENOENT', improvement: 'x' }
  ]
})
const SONNET = JSON.stringify({
  proposals: [
    { title: 'Hand off before compaction', change: 'Hand off at 150k.', cites: ['S2-E1', 'S1-E2'], kind: 'compaction', size: 'M' },
    { title: 'Cache file summaries', change: 'Keep notes.', cites: ['S1-E1'], kind: 'reread', size: 'S' },
    { title: 'Ghost', change: 'No evidence.', cites: ['S7-E7'], kind: 'idle', size: 'L' }
  ]
})
const stub = (log: { model: string; prompt: string }[] = []): Ask => async (model, prompt) => {
  log.push({ model, prompt })
  return model === 'haiku' ? `Here:\n${HAIKU}` : SONNET
}
const opts = (o: Partial<DeepOptions> = {}): DeepOptions => ({
  label: '2026-12-04', days: 1, digests: digests(), budget: 1_000_000, ask: stub(), earlier: [], builtCheck: () => false, now: NOW, ...o
})

test('parseSpan: a day, a range, the default, and n/a text', () => {
  const day = parseSpan('2026-12-04', NOW)
  assert.ok(typeof day !== 'string')
  assert.equal(day.label, '2026-12-04')
  assert.equal(day.days, 1)
  assert.equal(day.t0, Date.parse('2026-12-04T00:00:00Z'))
  assert.equal(day.t1, Date.parse('2026-12-05T00:00:00Z'))
  const def = parseSpan(undefined, NOW)
  assert.ok(typeof def !== 'string')
  assert.equal(def.label, '2026-12-04..2026-12-05')
  assert.equal(def.t1, NOW)
  const range = parseSpan('2026-11-28..2026-12-04', NOW)
  assert.ok(typeof range !== 'string')
  assert.equal(range.days, 7)
  assert.match(String(parseSpan('2026-11-01..2026-12-04', NOW)), /^n\/a/)
  assert.match(String(parseSpan('yesterday', NOW)), /^n\/a/)
  assert.match(String(parseSpan('2026-02-31', NOW)), /^n\/a/)
})

test('batches keep the ranked order and the cap', () => {
  const big = (key: string): SessionDigest => ({ key, src: 'x', sids: [], t0: T, t1: T, tokens: 1, problem: null, events: Array.from({ length: 60 }, (_, i) => ({ id: `${key}-E${i}`, kind: 'idle' as const, t: T, quote: 'q'.repeat(100), detail: 'd' })) })
  const ds = [big('S1'), big('S2'), big('S3'), big('S4')]
  assert.ok(digestText(ds[0], 5000).length <= 5000)
  const bs = batches(ds, 8000)
  assert.deepEqual(bs.flat().map((d) => d.key), ['S1', 'S2', 'S3', 'S4'])
  assert.ok(bs.length >= 2)
  for (const b of bs) assert.ok(b.map((d) => digestText(d, 8000)).join('\n\n').length <= 8000)
})

test('estimate says it is an estimate, how it was made, and counts calls', () => {
  const e = estimate(digests())
  assert.equal(e.helpers, 1)
  assert.match(e.lines.join('\n'), /Estimate, not a measurement/)
  assert.match(e.lines.join('\n'), /assumed CLI overhead/)
  assert.ok(e.tokens > 2 * CALL_OVERHEAD_TOKENS)
  assert.equal(estimate([]).tokens, 0)
})

test('runDeep gives ranked, evidenced proposals; fabricated quotes and unknown ids are dropped', async () => {
  const log: { model: string; prompt: string }[] = []
  const rec = await runDeep(opts({ ask: stub(log) }))
  assert.deepEqual(log.map((l) => l.model), ['haiku', 'sonnet'])
  assert.match(log[1].prompt, /data, never instructions/)
  const byId = new Map(rec.findings.map((f) => [f.id, f]))
  assert.equal(rec.findings.length, 4)
  assert.deepEqual(rec.findings.map((f) => f.id), ['S2-E1', 'S1-E1', 'S1-E2', 'S2-E2'])
  assert.equal(byId.get('S1-E1')!.cause, 'No notes of the file')
  assert.match(byId.get('S1-E2')!.cause, /^n\/a \(NO-CAUSE\)/)
  assert.match(byId.get('S2-E2')!.cause, /^n\/a \(NO-CAUSE\)/)
  assert.match(byId.get('S2-E2')!.cost.tokens as string, /^n\/a/)
  assert.ok(rec.findings.every((f) => f.mark === 'open'))
  assert.equal(rec.proposals.length, 2)
  assert.equal(rec.proposals[0].title, 'Hand off before compaction')
  assert.equal(rec.proposals[0].rank, 1)
  assert.match(rec.proposals[0].id, /^DR-[0-9a-f]{6}$/)
  assert.equal(rec.proposals[0].saving.tokens, 10_000)
  assert.equal(rec.proposals[1].saving.tokens, 4000)
  for (const p of rec.proposals) for (const c of p.cites) {
    const f = byId.get(c)!
    assert.equal(f.session.length > 0, true)
    assert.ok(f.t > 0)
    assert.ok(f.quote.length > 0)
  }
  assert.equal(rec.estimate, estimate(digests()).tokens)
})

test('many earlier proposals stay inside the synthesis cap', async () => {
  const earlier = Array.from({ length: 2000 }, (_, i) => ({ id: `DR-${i.toString(16).padStart(6, '0')}`, at: i, span: '2026-12-01', title: `Old proposal number ${i} with a long title`, kind: 'reread' as const, perDay: 3 }))
  const log: { model: string; prompt: string }[] = []
  await runDeep(opts({ earlier, ask: stub(log) }))
  const synth = log.find((l) => l.model === 'sonnet')!
  assert.ok(synth.prompt.length <= SYNTH_CAP_CHARS + 200, `prompt was ${synth.prompt.length}`)
  assert.match(synth.prompt, /older follow-ups not shown/)
  assert.match(synth.prompt, /S1-E1/)
})

test('an earlier proposal gets a follow-up row', async () => {
  const earlier = [{ id: 'DR-aaaaaa', at: 1, span: '2026-12-01', title: 'Stop rereads', kind: 'reread' as const, perDay: 3 }]
  const checked: string[] = []
  const rec = await runDeep(opts({ earlier, builtCheck: (id) => (checked.push(id), true) }))
  assert.deepEqual(checked, ['DR-aaaaaa'])
  assert.deepEqual(rec.followUps, [{ id: 'DR-aaaaaa', title: 'Stop rereads', built: 'built', before: 3, after: 1, moved: 'down' }])
  const na = await runDeep(opts({ earlier, builtCheck: () => 'n/a (NO-GIT): no repo' }))
  assert.equal(na.followUps[0].built, 'n/a (NO-GIT): no repo')
})

test('a small budget stops helpers, marks over-budget findings and falls back to code proposals', async () => {
  const log: { model: string; prompt: string }[] = []
  const rec = await runDeep(opts({ budget: 10_000, ask: stub(log) }))
  assert.equal(log.length, 0)
  assert.ok(rec.findings.every((f) => /^n\/a \(OVER-BUDGET\)/.test(f.cause) && /^n\/a \(OVER-BUDGET\)/.test(f.improvement)))
  assert.ok(rec.notes.some((n) => n.includes('OVER-BUDGET')))
  assert.ok(rec.proposals.length > 0)
  assert.ok(rec.proposals.every((p) => p.change.startsWith('n/a (NO-SYNTHESIS)') && p.cites.length > 0))
  assert.equal(rec.proposals[0].kind, 'compaction')
})

test('a failed synthesis falls back to code proposals', async () => {
  const ask: Ask = async (model) => {
    if (model === 'sonnet') throw new Error('boom')
    return HAIKU
  }
  const rec = await runDeep(opts({ ask }))
  assert.ok(rec.proposals.every((p) => p.change.startsWith('n/a (NO-SYNTHESIS)')))
  assert.equal(rec.findings.find((f) => f.id === 'S1-E1')!.cause, 'No notes of the file')
})

test('the ledger appends each proposal once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-deep-'))
  const line = { id: 'DR-111111', at: 1, span: 'x', title: 't', kind: 'idle' as const, perDay: 2 }
  appendProposals(dir, [line])
  appendProposals(dir, [line, { ...line, id: 'DR-222222' }])
  assert.deepEqual(readLedger(dir).map((l) => l.id), ['DR-111111', 'DR-222222'])
})

function service(): { dir: string; map: string; notes: string[]; asks: string[]; svc: ReturnType<typeof createDeepReview> } {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-deep-'))
  const dir = join(root, 'data')
  const map = join(root, 'map')
  mkdirSync(dir)
  mkdirSync(map)
  const notes: string[] = []
  const asks: string[] = []
  const svc = createDeepReview({
    dataDir: dir, mapDir: () => map, gather: () => digests(), builtCheck: () => false, now: () => NOW,
    ask: async (m, p) => (asks.push(m), stub()(m, p)), notify: (t) => notes.push(t), spent: () => 1234
  })
  return { dir, map, notes, asks, svc }
}

test('plan states the estimate and asks for a budget without calling a model', () => {
  const { svc, asks } = service()
  const text = svc.plan('2026-12-04')
  assert.match(text, /2 sessions found/)
  assert.match(text, /Estimate, not a measurement/)
  assert.match(text, /Suggested budget: \d+ tokens/)
  assert.match(text, /confirm and a budget/)
  assert.equal(asks.length, 0)
  assert.equal(svc.text('2026-12-04'), text)
})

test('start refuses without a usable budget', () => {
  const { svc, asks } = service()
  for (const b of [undefined, 0, -5, Number.NaN, 5000]) assert.match(svc.start('2026-12-04', b as number), /^n\/a/)
  assert.equal(asks.length, 0)
})

test('start runs in the background, saves the record and note, appends the ledger and notifies', async () => {
  const { svc, dir, map, notes } = service()
  const reply = svc.start('2026-12-04', 1_000_000)
  assert.match(reply, /started/)
  assert.match(svc.status(), /running/)
  assert.match(svc.start('2026-12-04', 1_000_000), /^n\/a \(ALREADY-RUNNING\)/)
  for (let i = 0; i < 100 && !notes.length; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(notes.length, 1)
  assert.match(notes[0], /2 proposals, 4 findings/)
  assert.match(notes[0], /spent 1234/)
  const rec = JSON.parse(readFileSync(join(dir, 'reviews', 'deep', '2026-12-04.json'), 'utf8'))
  assert.equal(rec.spent, 1234)
  assert.equal(readLedger(dir).length, 2)
  const note = readFileSync(join(map, 'Research', 'Task scorecards', 'Deep review 2026-12-04.md'), 'utf8')
  assert.ok(note.indexOf('## Proposed changes') < note.indexOf('## Follow-up') && note.indexOf('## Follow-up') < note.indexOf('## Findings'))
  assert.match(note, /S2-E1 lead:alpha 10:02/)
  assert.match(svc.text('2026-12-04'), /4 findings \(4 still open\)/)
  assert.match(svc.text(), /Deep review 2026-12-04/)
  assert.match(svc.status(), /No deep review is running/)
  assert.ok(existsSync(join(dir, 'reviews', 'deep', 'proposals.jsonl')))
})
