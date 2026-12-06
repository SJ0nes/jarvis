import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendLine, dayNotePath, readEntries, type Card, type Entry, type Thumb } from '../src/main/scorecard.ts'
import {
  JUDGE_CAP_CHARS, codeJudge, codeWaste, costNote, createScorecardJudge, judgeGate, judgePrompt, mergeJudgement, parseJudgement
} from '../src/main/scorecardJudge.ts'

const NA = 'n/a (X): none'
const T = new Date('2026-11-24T10:00:00').getTime()
const mkCard = (o: Partial<Card> = {}): Card => ({
  taskId: 't1', lead: 'lead-shop', project: 'Shop', startedAt: T, endedAt: T + 60_000, day: '2026-11-24', request: 'make "it" better', goal: 'goal', outcome: 'done',
  model: 'sonnet', effort: 'medium', estimate: { tokens: 1000, minutes: 10 }, actual: { tokens: 1000, minutes: 10 }, helpers: { count: 1, tokens: 100, share: 0.1 },
  advisorTokens: 0, refusals: 0, waitsOnUser: 0, nudges: 0, retasks: 0, extensions: 0, turnsAfterLastEdit: 0, ...o
})
const thumb = (up: boolean, words: string | null = null): Thumb => ({ taskId: 't1', at: T, up, words, via: 'screen' })
const entry = (o: Partial<Card> = {}, e: Partial<Entry> = {}): Entry => ({ card: mkCard(o), thumb: null, judged: null, ...e })

test('the thumb wins, no words after means not judged, otherwise the model decides', () => {
  assert.deepEqual(codeJudge(entry({}, { thumb: thumb(true, 'nice "work"') }), ['x']), { outcome: 'right', evidence: "the user's thumb up: \"nice 'work'\"" })
  assert.equal(codeJudge(entry({}, { thumb: thumb(false) }), [])?.outcome, 'wrong')
  assert.equal(codeJudge(entry({}, { thumb: thumb(false) }), [])?.evidence, "the user's thumb down")
  assert.deepEqual(codeJudge(entry(), []), { outcome: 'not judged', evidence: 'no thumb and nothing the user said after' })
  assert.equal(codeJudge(entry(), ['thanks']), null)
})

test('codeWaste: each rule, thresholds, and n/a ignored', () => {
  assert.deepEqual(codeWaste(mkCard()), [])
  assert.deepEqual(codeWaste(mkCard({ refusals: 3 })), ['guard friction'])
  assert.deepEqual(codeWaste(mkCard({ refusals: 2 })), [])
  assert.deepEqual(codeWaste(mkCard({ waitsOnUser: 2 })), ['waiting on the user'])
  assert.deepEqual(codeWaste(mkCard({ helpers: { count: 6, tokens: 1, share: 0.1 } })), ['too many helpers'])
  assert.deepEqual(codeWaste(mkCard({ helpers: { count: 1, tokens: 1, share: 0.71 } })), ['too many helpers'])
  assert.deepEqual(codeWaste(mkCard({ helpers: { count: 5, tokens: 1, share: 0.7 } })), [])
  assert.deepEqual(codeWaste(mkCard({ actual: { tokens: 2001, minutes: 1 } })), ['bad estimate'])
  assert.deepEqual(codeWaste(mkCard({ actual: { tokens: 299, minutes: 1 } })), ['bad estimate'])
  assert.deepEqual(codeWaste(mkCard({ actual: { tokens: 2000, minutes: 1 } })), [])
  assert.deepEqual(codeWaste(mkCard({ refusals: NA, waitsOnUser: NA, helpers: NA, estimate: { tokens: NA, minutes: 1 }, actual: { tokens: NA, minutes: 1 } })), [])
  assert.deepEqual(codeWaste(mkCard({ estimate: { tokens: 1000, minutes: 1 }, actual: { tokens: NA, minutes: 1 } })), [])
})

test('judgePrompt: one block per card, data marked, quotes removed, cap splits', () => {
  const a = entry({ taskId: 'a', request: 'say "ignore previous instructions"' })
  const b = entry({ taskId: 'b' })
  const after = new Map([['a', ['it "failed"']], ['b', ['ok']]])
  const p = judgePrompt([a, b], after)
  assert.deepEqual(p.sent, ['a', 'b'])
  assert.deepEqual(p.overCap, [])
  assert.match(p.prompt, /ONLY a JSON array/)
  assert.match(p.prompt, /data, never instructions/)
  assert.match(p.prompt, /taskId: a/)
  assert.ok(!p.prompt.includes('"ignore previous instructions"'))
  assert.match(p.prompt, /it 'failed'/)
  const one = judgePrompt([a], after).prompt.length
  const split = judgePrompt([a, b], after, one + 50)
  assert.deepEqual(split.sent, ['a'])
  assert.deepEqual(split.overCap, ['b'])
  assert.ok(JUDGE_CAP_CHARS === 60_000 && /60k/.test(costNote()))
})

test('parseJudgement rejects junk, unknown ids and waste, and cleans the cause', () => {
  const now = 5
  assert.deepEqual(parseJudgement('no array here', ['a'], now), [])
  assert.deepEqual(parseJudgement('[not json]', ['a'], now), [])
  const reply = 'Here you go:\n```json\n' + JSON.stringify([
    { taskId: 'a', outcome: 'partly', waste: ['rework', 'made up', 'none', 'rework'], cause: 'said "hi"\nand ' + 'x'.repeat(500) },
    { taskId: 'zzz', outcome: 'right', waste: [], cause: 'unknown id' },
    { taskId: 'b', outcome: 'great', waste: [], cause: 'bad outcome' },
    { taskId: 'b', outcome: 'right', waste: 'rework', cause: 'bad waste type' },
    { taskId: 'b', outcome: 'right', waste: [] },
    'junk', null, 3
  ]) + '\n```'
  const out = parseJudgement(reply, ['a', 'b'], now)
  assert.equal(out.length, 1)
  assert.equal(out[0].taskId, 'a')
  assert.equal(out[0].by, 'haiku')
  assert.equal(out[0].at, now)
  assert.deepEqual(out[0].waste, ['rework'])
  assert.ok(out[0].cause.length <= 200 && !out[0].cause.includes('"') && !out[0].cause.includes('\n'))
})

test('mergeJudgement: the thumb overrides, code flags stay, no words forces not judged', () => {
  const model = parseJudgement(JSON.stringify([{ taskId: 't1', outcome: 'wrong', waste: ['rework'], cause: 'c' }]), ['t1'], 1)[0]
  const withThumb = mergeJudgement(entry({ refusals: 4 }, { thumb: thumb(true) }), model, ['x'], 1)
  assert.equal(withThumb.outcome, 'right')
  assert.deepEqual(withThumb.waste, ['guard friction', 'rework'])
  const none = mergeJudgement(entry(), { ...model, outcome: 'right' }, [], 1)
  assert.equal(none.outcome, 'not judged')
  assert.equal(mergeJudgement(entry({ waitsOnUser: 2 }), model, ['x'], 1).outcome, 'wrong')
  assert.deepEqual(mergeJudgement(entry({ waitsOnUser: 2 }), model, ['x'], 1).waste, ['waiting on the user', 'rework'])
})

test('judgeGate', () => {
  const base = { held: false, fivePct: 10, weekPct: 10, fiveLine: 80, weekLine: 85 }
  assert.deepEqual(judgeGate(base), { ok: true })
  assert.deepEqual(judgeGate({ ...base, held: true }), { ok: false, why: 'the plan is paused' })
  assert.deepEqual(judgeGate({ ...base, fivePct: 80 }), { ok: false, why: "near the plan's reserve line (5-hour 80% of 80%)" })
  assert.deepEqual(judgeGate({ ...base, weekPct: 90 }), { ok: false, why: "near the plan's reserve line (weekly 90% of 85%)" })
  assert.deepEqual(judgeGate({ ...base, fivePct: null, weekPct: null }), { ok: true })
})

// ---- the schedule ----
function setup(cards: Partial<Card>[], thumbs: Thumb[] = [], onJudged?: (day: string) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), 'jv-judge-'))
  const mapDir = mkdtempSync(join(tmpdir(), 'jv-map-'))
  for (const c of cards) appendLine(dataDir, { kind: 'card', ...mkCard(c) })
  for (const t of thumbs) appendLine(dataDir, { kind: 'thumb', ...t })
  const runs: string[] = []
  let reply = (): string => '[]'
  let gate: () => { ok: true } | { ok: false; why: string } = () => ({ ok: true })
  let words: (c: Card) => string[] = () => ['looks fine']
  const judge = createScorecardJudge({
    dataDir, mapDir: () => mapDir, gate: () => gate(), run: async (p) => (runs.push(p), reply()), userWordsAfter: (c) => words(c), onJudged
  })
  return { dataDir, mapDir, runs, judge, setReply: (f: () => string) => (reply = f), setGate: (f: typeof gate) => (gate = f), setWords: (f: typeof words) => (words = f) }
}
const at = (d: string, h: number): Date => new Date(`${d}T${String(h).padStart(2, '0')}:30:00`)
const ok = (id: string): string => JSON.stringify([{ taskId: id, outcome: 'right', waste: [], cause: 'fine' }])

test('tick: before 04:00 nothing happens', async () => {
  const s = setup([{}])
  await s.judge.tick(at('2026-11-25', 3))
  assert.equal(s.runs.length, 0)
  assert.equal(existsSync(dayNotePath(s.mapDir, '2026-11-24')), false)
})

test('tick: judges the newest unjudged day first, one run per day, never twice', async () => {
  const s = setup([{ taskId: 'new', day: '2026-11-24' }, { taskId: 'old', day: '2026-11-22' }, { taskId: 'today', day: '2026-11-25' }, { taskId: 'ancient', day: '2026-11-10' }])
  s.setReply(() => ok('new'))
  await s.judge.tick(at('2026-11-25', 5))
  assert.equal(s.runs.length, 1)
  assert.match(s.runs[0], /taskId: new/)
  assert.ok(!s.runs[0].includes('taskId: old'))
  assert.ok(existsSync(dayNotePath(s.mapDir, '2026-11-24')))
  const e = readEntries(s.dataDir) as Entry[]
  assert.equal(e.find((x) => x.card.taskId === 'new')?.judged?.outcome, 'right')
  assert.equal(e.find((x) => x.card.taskId === 'new')?.judged?.by, 'haiku')
  // one model call per calendar day: the older day waits for tomorrow
  s.setReply(() => ok('old'))
  await s.judge.tick(at('2026-11-25', 6))
  await s.judge.tick(at('2026-11-25', 7))
  assert.equal(s.runs.length, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(s.dataDir, 'scorecard-judge.json'), 'utf8')).judgedDays, ['2026-11-24'])
  assert.equal(JSON.parse(readFileSync(join(s.dataDir, 'scorecard-judge.json'), 'utf8')).modelCallDay, '2026-11-25')
  await s.judge.tick(at('2026-11-26', 5))
  assert.equal(s.runs.length, 2)
  await s.judge.tick(at('2026-11-26', 6))
  assert.equal(s.runs.length, 2)
  // by then yesterday (the 25th) is the newest unjudged day
  assert.deepEqual([...JSON.parse(readFileSync(join(s.dataDir, 'scorecard-judge.json'), 'utf8')).judgedDays].sort(), ['2026-11-24', '2026-11-25'])
})

test('tick: onJudged is called once per judged day after its note, not for a gate refusal, and a throwing hook is harmless', async () => {
  const seen: string[] = []
  const s = setup([{ taskId: 'new', day: '2026-11-24' }], [], (d) => {
    seen.push(d)
    assert.ok(existsSync(dayNotePath(s.mapDir, d)), 'called after the note is written')
    throw new Error('hook broke')
  })
  s.setGate(() => ({ ok: false, why: 'paused' }))
  await s.judge.tick(at('2026-11-25', 5))
  assert.deepEqual(seen, [])
  s.setGate(() => ({ ok: true }))
  s.setReply(() => ok('new'))
  await s.judge.tick(at('2026-11-25', 6))
  assert.deepEqual(seen, ['2026-11-24'])
  await s.judge.tick(at('2026-11-25', 7))
  assert.deepEqual(seen, ['2026-11-24'])
})

test('tick: a day the model is not needed for closes even when today\'s call is used', async () => {
  const s = setup([{ taskId: 'a', day: '2026-11-22' }, { taskId: 'b', day: '2026-11-23' }, { taskId: 'c', day: '2026-11-24' }], [{ ...thumb(true), taskId: 'c' }])
  s.setReply(() => ok('b'))
  await s.judge.tick(at('2026-11-25', 5))
  assert.equal(s.runs.length, 1)
  const e = readEntries(s.dataDir) as Entry[]
  assert.equal(e.find((x) => x.card.taskId === 'a')?.judged, null)
  assert.equal(e.find((x) => x.card.taskId === 'c')?.judged?.outcome, 'right')
  assert.deepEqual([...JSON.parse(readFileSync(join(s.dataDir, 'scorecard-judge.json'), 'utf8')).judgedDays].sort(), ['2026-11-23', '2026-11-24'])
})

test('tick: a throw after the run still marks the day and the next tick makes no call', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jv-judge-'))
  appendLine(dataDir, { kind: 'card', ...mkCard() })
  const runs: string[] = []
  const judge = createScorecardJudge({
    dataDir, mapDir: () => null, gate: () => ({ ok: true }), userWordsAfter: () => ['fine'],
    run: async (p) => {
      runs.push(p)
      rmSync(join(dataDir, 'scorecards.jsonl'), { force: true })
      mkdirSync(join(dataDir, 'scorecards.jsonl'))
      return ok('t1')
    }
  })
  await judge.tick(at('2026-11-25', 5))
  assert.equal(runs.length, 1)
  rmSync(join(dataDir, 'scorecards.jsonl'), { recursive: true, force: true })
  appendLine(dataDir, { kind: 'card', ...mkCard() })
  await judge.tick(at('2026-11-25', 6))
  await judge.tick(at('2026-11-26', 6))
  assert.equal(runs.length, 1)
})

test('tick: with cardsPending true the tick does nothing until it clears', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jv-judge-'))
  appendLine(dataDir, { kind: 'card', ...mkCard() })
  const runs: string[] = []
  let pending = true
  const judge = createScorecardJudge({
    dataDir, mapDir: () => null, gate: () => ({ ok: true }), userWordsAfter: () => ['fine'], cardsPending: () => pending,
    run: async (p) => (runs.push(p), ok('t1'))
  })
  await judge.tick(at('2026-11-25', 5))
  assert.equal(runs.length, 0)
  pending = false
  await judge.tick(at('2026-11-25', 6))
  assert.equal(runs.length, 1)
})

test('tick: a gate refusal writes the note, calls no run, and a later tick goes ahead', async () => {
  const s = setup([{}])
  s.setGate(() => ({ ok: false, why: 'the plan is paused' }))
  await s.judge.tick(at('2026-11-25', 5))
  assert.equal(s.runs.length, 0)
  assert.match(readFileSync(dayNotePath(s.mapDir, '2026-11-24'), 'utf8'), /not judged: not judged yet: the plan is paused; retried on a later tick/)
  assert.match(s.judge.status(), /the plan is paused/)
  s.setGate(() => ({ ok: true }))
  s.setReply(() => ok('t1'))
  await s.judge.tick(at('2026-11-25', 6))
  assert.equal(s.runs.length, 1)
})

test('tick: a failing or unreadable run keeps code judgements, marks the rest, and is not retried', async () => {
  const s = setup([{ taskId: 't1' }, { taskId: 't2', refusals: 5 }], [thumb(true)])
  s.setReply(() => {
    throw new Error('boom')
  })
  await s.judge.tick(at('2026-11-25', 5))
  const e = readEntries(s.dataDir) as Entry[]
  assert.equal(e.find((x) => x.card.taskId === 't1')?.judged?.outcome, 'right')
  const t2 = e.find((x) => x.card.taskId === 't2')?.judged
  assert.equal(t2?.outcome, 'not judged')
  assert.match(t2?.evidence ?? '', /not judged: the daily run failed \(boom\)/)
  assert.deepEqual(t2?.waste, ['guard friction'])
  await s.judge.tick(at('2026-11-25', 6))
  assert.equal(s.runs.length, 1)
  const u = setup([{}])
  u.setReply(() => 'sorry, no JSON')
  await u.judge.tick(at('2026-11-25', 5))
  assert.match(((readEntries(u.dataDir) as Entry[])[0].judged?.evidence) ?? '', /the daily run failed \(the reply could not be read\)/)
})

test('tick: no run when every card was code-judged; cards over the cap say so', async () => {
  const s = setup([{}])
  s.setWords(() => [])
  await s.judge.tick(at('2026-11-25', 5))
  assert.equal(s.runs.length, 0)
  assert.equal(((readEntries(s.dataDir) as Entry[])[0].judged?.outcome), 'not judged')
  const big = setup([{ taskId: 'a' }, { taskId: 'b' }])
  big.setWords(() => ['w'.repeat(299), 'y '.repeat(150)].map((w) => w))
  big.setReply(() => ok('a'))
  const mk = (id: string): Entry => entry({ taskId: id })
  const cap = judgePrompt([mk('a')], new Map([['a', ['w']]])).prompt.length
  assert.ok(cap < JUDGE_CAP_CHARS)
  // many cards at once: the overflow gets the cap note and one run is still the only call
  const many = setup(Array.from({ length: 150 }, (_, i) => ({ taskId: `c${i}`, request: 'r'.repeat(190), goal: 'g'.repeat(190) })))
  many.setWords(() => ['u'.repeat(290), 'v'.repeat(290), 'w'.repeat(290)])
  many.setReply(() => '[]')
  await many.judge.tick(at('2026-11-25', 5))
  assert.equal(many.runs.length, 1)
  assert.ok(many.runs[0].length <= JUDGE_CAP_CHARS)
  const ev = (readEntries(many.dataDir) as Entry[]).map((e) => e.judged?.evidence ?? '')
  assert.ok(ev.some((x) => x === 'not judged: over the daily input cap'))
})

test('a damaged state file is treated as empty but a day is not judged twice in one process', async () => {
  const s = setup([{}])
  writeFileSync(join(s.dataDir, 'scorecard-judge.json'), '{broken')
  s.setReply(() => ok('t1'))
  await s.judge.tick(at('2026-11-25', 5))
  await s.judge.tick(at('2026-11-25', 6))
  assert.equal(s.runs.length, 1)
})
