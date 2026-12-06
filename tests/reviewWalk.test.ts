import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatFinding, formatPick, loadRecord, openFinding, pickFinding, saveRecord } from '../src/main/reviewWalk.ts'
import type { DeepRecord, Finding } from '../src/main/reviewTypes.ts'
import type { TodoAdd } from '../src/main/todoTools.ts'

const T = new Date(2026, 11, 4, 14, 32).getTime()
const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
  id, kind: 'reread', session: 'lead:demo', sid: 'sid1', t: T, quote: `quote of ${id}`, what: 'Read a.ts 5 times',
  cost: { tokens: 41000, minutes: 12 }, cause: 'no notes kept', improvement: `Keep notes (${id})`, mark: 'open', ...over,
})
const record = (): DeepRecord => ({
  span: '2026-12-04', at: 5, findings: [finding('S1-E1', { mark: 'skip' }), finding('S1-E2'), finding('S2-E1', { session: 'director' })],
  proposals: [], followUps: [], estimate: 1, budget: 2, spent: 'n/a (x): y', notes: [],
})
const spy = (): { calls: TodoAdd[]; add: (a: TodoAdd) => string } => {
  const calls: TodoAdd[] = []
  return { calls, add: (a) => (calls.push(a), 'Added T-1.') }
}

test('a formatted finding carries session, time, quote and how to mark', () => {
  const s = formatFinding(finding('S1-E3'), 2, 14)
  assert.match(s, /Finding 2 of 14 \(S1-E3, lead:demo, 2026-12-04 14:32\)/)
  assert.match(s, /Quote: 'quote of S1-E3'/)
  assert.match(s, /41k tokens, 12 min/)
  assert.match(s, /todo, task/)
})

test('next walks open findings in order', () => {
  let rec = record()
  assert.match(openFinding(rec, 'next'), /S1-E2/)
  const s = spy()
  rec = pickFinding(rec, 'S1-E2', 'skip', undefined, s.add).rec
  assert.match(openFinding(rec, 'next'), /S2-E1/)
  rec = pickFinding(rec, 'S2-E1', 'skip', undefined, s.add).rec
  assert.match(openFinding(rec, 'next'), /No open findings/)
})

test('todo calls todoAdd once with improvement and evidence, and marks it', () => {
  const s = spy()
  const r = pickFinding(record(), 'S1-E2', 'todo', undefined, s.add)
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].project, 'demo')
  assert.equal(s.calls[0].userAsked, true)
  assert.match(s.calls[0].text, /Keep notes \(S1-E2\)/)
  assert.match(s.calls[0].text, /Seen: lead:demo 2026-12-04 14:32: quote of S1-E2/)
  assert.equal(r.rec.findings[1].mark, 'todo')
  assert.equal(r.rec.findings[2].mark, 'open')
})

test('task returns the request and calls nothing; no project is an error', () => {
  const s = spy()
  const rec = record()
  const r = pickFinding(rec, 'S1-E2', 'task', 'other', s.add)
  assert.equal(s.calls.length, 0)
  assert.equal(r.result.kind, 'task')
  if (r.result.kind === 'task') {
    assert.equal(r.result.project, 'other')
    assert.match(r.result.goal, /Keep notes/)
    assert.match(r.result.goal, /quote of S1-E2/)
  }
  assert.match(formatPick(r.result), /queue_lead/)
  assert.match(formatPick(r.result), /Nothing was started/)
  assert.equal(rec.findings[1].mark, 'open')
  const e = pickFinding(rec, 'S2-E1', 'task', undefined, s.add)
  assert.equal(e.result.kind, 'error')
  assert.equal(e.rec, rec)
})

test('unpicked or skipped findings produce no todo and no task', () => {
  const s = spy()
  const r = pickFinding(record(), 'S1-E2', 'skip', undefined, s.add)
  assert.equal(r.result.kind, 'skip')
  assert.equal(s.calls.length, 0)
  assert.deepEqual(r.rec.findings.map((f) => f.mark), ['skip', 'skip', 'open'])
})

test('a second pick of the same finding is refused and unknown ids too', () => {
  const s = spy()
  const first = pickFinding(record(), 'S1-E2', 'todo', undefined, s.add)
  const second = pickFinding(first.rec, 'S1-E2', 'todo', undefined, s.add)
  assert.equal(second.result.kind, 'error')
  assert.equal(second.rec, first.rec)
  assert.equal(s.calls.length, 1)
  assert.equal(pickFinding(first.rec, 'nope', 'skip', undefined, s.add).result.kind, 'error')
})

test('the record survives save and load; the newest wins; missing is n/a', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rw-'))
  try {
    assert.match(String(loadRecord(dir)), /^n\/a/)
    const a = record()
    saveRecord(dir, a)
    saveRecord(dir, { ...a, span: '2026-12-05', at: 9 })
    assert.deepEqual(loadRecord(dir, '2026-12-04'), a)
    assert.equal((loadRecord(dir) as DeepRecord).span, '2026-12-05')
    assert.match(String(loadRecord(dir, '2020-01-01')), /^n\/a/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
