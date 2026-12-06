import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReviewTool } from '../src/main/review.ts'
import type { DeepApi, ReviewArgs } from '../src/main/reviewTypes.ts'

const stubDeep = (calls: string[]): DeepApi => ({
  plan: (s) => (calls.push(`plan ${s}`), 'PLAN'),
  start: (s, b) => (calls.push(`start ${s} ${b}`), 'STARTED'),
  status: () => 'STATUS',
  text: (s) => (calls.push(`text ${s}`), 'TEXT'),
  open: (f, s) => (calls.push(`open ${f} ${s}`), 'OPEN'),
  pick: (f, as, p, s) => (calls.push(`pick ${f} ${as} ${p} ${s}`), 'PICKED')
})

function rig(deep: DeepApi | null = null): { run: (f: ReviewArgs) => string; calls: string[] } {
  const calls: string[] = []
  const run = createReviewTool({
    daily: (day) => (calls.push(`daily ${day}`), 'DAILY'),
    week: () => (calls.push('week'), 'WEEK'),
    cards: (f) => (calls.push(`cards ${JSON.stringify(f)}`), 'CARDS'),
    task: (w) => (calls.push(`task ${w}`), 'TASK'),
    deep
  })
  return { run, calls }
}

test('daily, week, cards and task go to their readers', () => {
  const { run, calls } = rig()
  assert.equal(run({ kind: 'daily', day: '2026-12-01' }), 'DAILY')
  assert.equal(run({ kind: 'daily' }), 'DAILY')
  assert.equal(run({ kind: 'week' }), 'WEEK')
  assert.equal(run({ kind: 'cards', project: 'p', limit: 5 }), 'CARDS')
  assert.equal(run({ kind: 'task', task: 'lead-a' }), 'TASK')
  assert.deepEqual(calls, ['daily 2026-12-01', 'daily undefined', 'week', 'cards {"project":"p","limit":5}', 'task lead-a'])
})

test('task needs a task', () => {
  const { run, calls } = rig()
  assert.match(run({ kind: 'task' }), /give `task`/)
  assert.deepEqual(calls, [])
})

test('deep without a deep review is n/a', () => {
  assert.match(rig(null).run({ kind: 'deep' }), /^n\/a \(NO-DEEP\)/)
})

test('deep routes: summary, open, pick, start', () => {
  const calls: string[] = []
  const { run } = rig(stubDeep(calls))
  assert.equal(run({ kind: 'deep', span: '2026-12-04' }), 'TEXT')
  assert.equal(run({ kind: 'deep', finding: 'next' }), 'OPEN')
  assert.equal(run({ kind: 'deep', finding: 'S1-E2', pick: 'task', project: 'shop' }), 'PICKED')
  assert.equal(run({ kind: 'deep', confirm: true, budget: 500_000 }), 'STARTED')
  assert.equal(run({ kind: 'deep', confirm: false }), 'TEXT')
  assert.deepEqual(calls, ['text 2026-12-04', 'open next undefined', 'pick S1-E2 task shop undefined', 'start undefined 500000', 'text undefined'])
})

test('deep: confirm without a positive budget is refused and starts nothing', () => {
  const calls: string[] = []
  const { run } = rig(stubDeep(calls))
  for (const f of [{ confirm: true }, { confirm: true, budget: 0 }, { confirm: true, budget: -5 }] as const) {
    assert.match(run({ kind: 'deep', ...f }), /estimated cost.*budget/)
  }
  assert.deepEqual(calls, [])
})

test('deep: pick needs a finding', () => {
  const calls: string[] = []
  assert.match(rig(stubDeep(calls)).run({ kind: 'deep', pick: 'skip' }), /pick needs `finding`/)
  assert.deepEqual(calls, [])
})

test('arguments that do not belong to the kind are rejected', () => {
  const calls: string[] = []
  const { run } = rig(stubDeep(calls))
  const bad: ReviewArgs[] = [
    { kind: 'daily', budget: 5 },
    { kind: 'week', day: '2026-12-01' },
    { kind: 'cards', confirm: true },
    { kind: 'task', task: 'a', limit: 3 },
    { kind: 'deep', day: '2026-12-01' },
    { kind: 'deep', task: 'x' },
    { kind: 'deep', budget: 10 }
  ]
  for (const f of bad) assert.match(run(f), /does not belong|do not belong|only goes with|only go with/, JSON.stringify(f))
  assert.deepEqual(calls, [])
})
