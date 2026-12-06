// The resource hold (src/main/resourceWatch.ts): when it starts and ends, the profile's limits, and the reader.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createResourceReader, DEFAULT_LIMITS, holdLine, limitsFrom, NOT_HELD, stepResources, viewOf, type HoldState, type Reading } from '../src/main/resourceWatch.ts'

const GB = 1024 ** 3
const read = (freeGb: number | null, cpuPercent: number | null, note = ''): Reading => ({ freeGb, cpuPercent, note })

/** Feeds a reading every 2 s from `from` to `to` seconds; returns the last state and the seconds that had an action. */
function run(state: HoldState, reading: Reading, from: number, to: number): { state: HoldState; acts: string[] } {
  const acts: string[] = []
  for (let s = from; s <= to; s += 2) {
    const step = stepResources(state, reading, DEFAULT_LIMITS, s * 1000)
    state = step.state
    for (const a of step.actions) acts.push(`${a.kind}@${s}`)
  }
  return { state, acts }
}

test('low memory holds on the second sample in a row, once', () => {
  const one = run(NOT_HELD, read(3.9, 10), 0, 0)
  assert.equal(one.state.held, false)
  assert.deepEqual(run(one.state, read(3.9, 10), 2, 20).acts, ['hold@2'])
  // One good sample in between starts the count again.
  const gap = run(run(NOT_HELD, read(3, 10), 0, 0).state, read(5, 10), 2, 2)
  assert.equal(run(gap.state, read(3, 10), 4, 4).state.held, false)
  assert.equal(run(NOT_HELD, read(4, 10), 0, 60).state.held, false, 'at the line is not below it')
})

test('CPU holds only when above its line for the whole period', () => {
  const r = run(NOT_HELD, read(20, 95), 0, 80)
  assert.deepEqual(r.acts, ['hold@60'])
  assert.match(r.state.reason, /95%/)
  const dipped = run(run(NOT_HELD, read(20, 95), 0, 58).state, read(20, 50), 60, 60)
  assert.deepEqual(run(dipped.state, read(20, 95), 62, 120).acts, [])
  assert.equal(run(NOT_HELD, read(20, 90), 0, 200).state.held, false, 'at the line is not above it')
})

test('a pause between samples does not count as continuous load', () => {
  const before = run(NOT_HELD, read(20, 95), 0, 10).state
  assert.equal(run(before, read(20, 95), 600, 602).state.held, false)
})

test('recovery needs the margin for 30 s', () => {
  const held = run(NOT_HELD, read(2, 10), 0, 2).state
  assert.equal(held.held, true)
  // Above the line but inside the margin: still held.
  assert.equal(run(held, read(5.9, 10), 4, 100).state.held, true)
  assert.deepEqual(run(held, read(6, 74), 4, 60).acts, ['recover@34'])
  // A bad sample starts the 30 s again.
  const almost = run(held, read(6, 74), 4, 30).state
  const bad = run(almost, read(5, 74), 32, 32).state
  assert.deepEqual(run(bad, read(6, 74), 34, 80).acts, ['recover@64'])
})

test('the margin applies only to what caused the hold, or would later have started one itself', () => {
  // A memory hold: a CPU that was never over its line does not keep it.
  const memory = run(NOT_HELD, read(2, 80), 0, 2).state
  assert.deepEqual(run(memory, read(6, 80), 4, 60).acts, ['recover@34'])
  // Over its line for less than the period adds nothing; for the whole period it does.
  // (Memory stays inside its margin meanwhile, so the hold lasts.)
  const spike = run(memory, read(5, 95), 4, 62).state
  assert.deepEqual(run(spike, read(6, 80), 64, 120).acts, ['recover@94'])
  const crossed = run(memory, read(5, 95), 4, 64).state
  assert.equal(run(crossed, read(6, 80), 66, 160).state.held, true)
  assert.deepEqual(run(crossed, read(6, 74), 66, 120).acts, ['recover@96'])
  // A CPU hold: memory inside its margin, or one sample under its line, does not keep it.
  const cpu = run(NOT_HELD, read(5, 95), 0, 60).state
  assert.equal(run(cpu, read(5, 75), 62, 160).state.held, true)
  assert.deepEqual(run(cpu, read(5, 74), 62, 120).acts, ['recover@92'])
  const one = run(cpu, read(3, 74), 62, 62).state
  assert.deepEqual(run(one, read(5, 74), 64, 120).acts, ['recover@92'])
  const low = run(cpu, read(3, 74), 62, 64).state
  assert.equal(run(low, read(5, 74), 66, 160).state.held, true)
  // The next hold starts clean.
  const after = run(crossed, read(6, 10), 66, 100).state
  assert.deepEqual(run(run(after, read(2, 80), 102, 104).state, read(6, 80), 106, 160).acts, ['recover@136'])
})

test('an unreadable value never holds, and never keeps a hold', () => {
  const none = read(null, null, 'nothing to read')
  assert.equal(run(NOT_HELD, none, 0, 200).state.held, false)
  assert.equal(run(run(NOT_HELD, read(2, 10), 0, 0).state, none, 2, 2).state.held, false)
  const held = run(NOT_HELD, read(2, 10), 0, 2).state
  assert.deepEqual(run(held, none, 4, 60).acts, ['recover@34'])
})

test('the line and the view carry real readings only', () => {
  const reading = read(null, 97.4, 'free memory could not be read')
  const state = run(NOT_HELD, reading, 0, 60).state
  assert.deepEqual(viewOf(state, reading), { held: true, reason: state.reason, freeGb: null, cpuPercent: 97, note: 'free memory could not be read' })
  const line = holdLine(state, reading)
  assert.match(line, /free memory n\/a \(free memory could not be read\)/)
  assert.match(line, /CPU 97%/)
  assert.doesNotMatch(line, /\n|0 GB|null/)
  assert.equal(viewOf(NOT_HELD, read(3.96, 1)).freeGb, 3.9)
})

test('the profile sets the lines, false turns it off, bad values fall back', () => {
  assert.deepEqual(DEFAULT_LIMITS, { minFreeGb: 4, maxCpuPercent: 90, cpuSeconds: 60 })
  assert.equal(limitsFrom(false), null)
  for (const v of [undefined, null, true, 'off', 7, {}, []]) assert.deepEqual(limitsFrom(v), DEFAULT_LIMITS, String(v))
  assert.deepEqual(limitsFrom({ minFreeGb: 8, maxCpuPercent: 80, cpuSeconds: 30 }), { minFreeGb: 8, maxCpuPercent: 80, cpuSeconds: 30 })
  assert.deepEqual(limitsFrom({ minFreeGb: -1, maxCpuPercent: 150, cpuSeconds: 'x' }), DEFAULT_LIMITS)
  assert.deepEqual(limitsFrom({ minFreeGb: 2, maxCpuPercent: 10, cpuSeconds: 0 }), { ...DEFAULT_LIMITS, minFreeGb: 2 })
})

test('the reader gives free memory at once and CPU load from the time between samples', () => {
  let idle = 100
  let user = 100
  const reader = createResourceReader({ freemem: () => 6 * GB, cpus: () => [{ times: { user, nice: 0, sys: 0, idle, irq: 0 } }] })
  const first = reader()
  assert.equal(first.freeGb, 6)
  assert.equal(first.cpuPercent, null)
  assert.match(first.note, /CPU/)
  user += 75
  idle += 25
  assert.deepEqual(reader(), { freeGb: 6, cpuPercent: 75, note: '' })
  assert.equal(reader().cpuPercent, null, 'no time passed')
})

test('the reader says why a value cannot be read', () => {
  const broken = createResourceReader({
    freemem: () => {
      throw new Error('boom')
    },
    cpus: () => []
  })
  for (const r of [broken(), broken()]) {
    assert.equal(r.freeGb, null)
    assert.equal(r.cpuPercent, null)
    assert.match(r.note, /free memory/)
    assert.match(r.note, /CPU/)
  }
})
