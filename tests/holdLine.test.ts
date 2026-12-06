import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holdLine } from '../src/renderer/src/holdLine.ts'
import { DEFAULT_LIMITS, NOT_HELD, stepResources, viewOf, type HoldState } from '../src/main/resourceWatch.ts'

const clear = { held: false, reason: '', freeGb: 12, cpuPercent: 20, note: '' }

test('says nothing when not held and readable, or with no state', () => {
  assert.equal(holdLine(clear, true), '')
  assert.equal(holdLine(null, true), '')
})

test('not held with an unreadable value shows n/a and the note', () => {
  assert.equal(holdLine({ ...clear, cpuPercent: null, note: 'CPU times could not be read' }, true), 'Resource watch: CPU n/a (CPU times could not be read)')
})

test('held: the cause from the real step, and the latest readings rather than the reason figures', () => {
  let state: HoldState = NOT_HELD
  const low = { freeGb: 2, cpuPercent: 99, note: '' }
  for (let t = 0; t <= DEFAULT_LIMITS.cpuSeconds * 1000; t += 2000) state = stepResources(state, low, DEFAULT_LIMITS, t).state
  const line = holdLine(viewOf(state, { freeGb: 5.25, cpuPercent: 40, note: '' }), true)
  assert.equal(line, 'Holding new lead starts and heavy runs: the PC is low on memory and busy. 5.2 GB memory free, CPU 40%')
})

test('held with a null value shows n/a with the note, never a number', () => {
  const r = { held: true, reason: '2 GB free, below the 4 GB line', freeGb: 2, cpuPercent: null, note: 'CPU times could not be read' }
  assert.equal(holdLine(r, true), 'Holding new lead starts and heavy runs: the PC is low on memory. 2 GB memory free, CPU n/a (CPU times could not be read)')
})

test('held with readings that are not current shows no figures', () => {
  const r = { held: true, reason: 'CPU 97%, above 90% for 60 s', freeGb: 8, cpuPercent: 97, note: '' }
  assert.equal(holdLine(r, false), 'Holding new lead starts and heavy runs: the PC is busy.')
})
