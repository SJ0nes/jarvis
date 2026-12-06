// The stall count: three 5-min looks without growth raise one event; growth and waiting on the user do not count; retasks lead to stop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newStallCount as newStall, progressBytes, quietHolds, stallLine, stepStallCount as stepStall, type StallLook, type StallCount as StallState } from '../src/main/stallCount.ts'

const look = (progress: number, o: Partial<StallLook> = {}): StallLook => ({ progress, waitingOnUser: false, retasked: false, ...o })

/** Feeds looks in order; returns the final state and how many raised `stalled` and `stop`. */
function run(looks: StallLook[], from: StallState = newStall()): { state: StallState; stalls: number; stops: number } {
  let state = from
  let stalls = 0
  let stops = 0
  for (const l of looks) {
    const o = stepStall(state, l)
    state = o.state
    if (o.stalled) stalls++
    if (o.stop) stops++
  }
  return { state, stalls, stops }
}

test('three looks without growth raise exactly one stalled, then the count restarts', () => {
  // The first look only sets the baseline.
  assert.equal(run([look(100), look(100), look(100)]).stalls, 0)
  const r = run([look(100), look(100), look(100), look(100)])
  assert.equal(r.stalls, 1)
  assert.equal(r.state.count, 0)
  assert.equal(run([look(100), look(100), look(100), look(100), look(100), look(100)]).stalls, 1)
  assert.equal(run([look(100), look(100), look(100), look(100), look(100), look(100), look(100)]).stalls, 2)
})

test('growth resets the count', () => {
  const r = run([look(100), look(100), look(100), look(150), look(150), look(150)])
  assert.equal(r.stalls, 0)
  assert.equal(r.state.count, 2)
})

test('waiting on the user does not count', () => {
  const w = { waitingOnUser: true }
  assert.equal(run([look(100), look(100, w), look(100, w), look(100, w), look(100, w), look(100, w)]).stalls, 0)
  // It resumes counting where it left off.
  const r = run([look(100), look(100), look(100, w), look(100, w), look(100)])
  assert.equal(r.state.count, 2)
  assert.equal(run([look(100), look(100), look(100, w), look(100), look(100)]).stalls, 1)
})

test('after 2 retasks that did not clear it the event says stop', () => {
  const stall = [look(100), look(100), look(100), look(100)]
  let r = run(stall)
  assert.equal(r.stalls, 1)
  assert.equal(r.stops, 0)
  // A retask before the first stalled event is not counted.
  assert.equal(run([look(100), look(100, { retasked: true })]).state.retasks, 0)
  // First retask, stalls again: still no stop.
  r = run([look(100, { retasked: true }), look(100), look(100), look(100)], r.state)
  assert.equal(r.state.retasks, 1)
  assert.equal(r.stalls, 1)
  assert.equal(r.stops, 0)
  // Second retask, stalls again: stop.
  r = run([look(100, { retasked: true }), look(100), look(100), look(100)], r.state)
  assert.equal(r.state.retasks, 2)
  assert.equal(r.stalls, 1)
  assert.equal(r.stops, 1)
  assert.match(stallLine('Lead', 'a', true), /stop_lead/)
  assert.doesNotMatch(stallLine('Lead', 'a', false), /stop_lead/)
})

test('a fresh state (new start or REPORT done) begins again', () => {
  const stalled = run([look(100), look(100), look(100), look(100)]).state
  assert.equal(stalled.raised, true)
  const fresh = newStall()
  assert.deepEqual(fresh, { last: null, count: 0, raised: false, retasks: 0 })
  assert.equal(run([look(100), look(100), look(100)], fresh).stalls, 0)
})

test('a telling stands only for the same task with nothing written since', () => {
  const told = { taskId: 't1', bytes: 100 }
  assert.equal(quietHolds(told, 't1', 100), true)
  assert.equal(quietHolds(told, 't2', 100), false, 'a new task did not lapse it')
  assert.equal(quietHolds(told, undefined, 100), false)
  assert.equal(quietHolds(told, 't1', 140), false, 'new bytes did not lapse it')
  assert.equal(quietHolds(told, 't1', null), false)
  assert.equal(quietHolds(undefined, 't1', 100), false)
})

test('progress is the lead transcript plus its helper transcripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stall-'))
  try {
    const t = join(dir, 's1.jsonl')
    writeFileSync(t, 'x'.repeat(100))
    assert.equal(progressBytes(t), 100)
    assert.equal(progressBytes(null), null)
    assert.equal(progressBytes(join(dir, 'missing.jsonl')), null)
    const sub = join(dir, 's1', 'subagents')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'agent-h1.jsonl'), 'y'.repeat(40))
    assert.equal(progressBytes(t), 140)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
