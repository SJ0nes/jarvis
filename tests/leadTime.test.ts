import { test } from 'node:test'
import assert from 'node:assert/strict'
import { leadTime, type LeadTimeInput } from '../src/shared/leadTime.ts'

const bar = (used: number, estimate = 20, budget = 40) => {
  const r = leadTime({ used, estimate, budget })
  assert.ok(!('na' in r))
  return r
}

test('under the estimate: minutes left, no marks, the scale is the estimate', () => {
  assert.deepEqual(bar(12), { label: '12 of 20 min, 8 left', state: 'ok', percent: 60, left: 8, over: 0, fill: 60, estimateAt: null, budgetAt: null })
})

test('exactly on the estimate is still ok, with 0 left', () => {
  assert.deepEqual(bar(20), { label: '20 of 20 min, 0 left', state: 'ok', percent: 100, left: 0, over: 0, fill: 100, estimateAt: null, budgetAt: null })
})

test('over the estimate: the scale grows to the time used and the estimate is marked', () => {
  const r = bar(25)
  assert.equal(r.label, '25 of 20 min, 5 over estimate')
  assert.equal(r.state, 'over')
  assert.equal(r.percent, 125)
  assert.equal(r.left, 0)
  assert.equal(r.over, 5)
  assert.equal(r.fill, 100)
  assert.equal(r.estimateAt, 80)
  assert.equal(r.budgetAt, null)
})

test('exactly on the budget is not past it', () => {
  const r = bar(40)
  assert.equal(r.label, '40 of 20 min, 20 over estimate')
  assert.equal(r.state, 'over')
  assert.equal(r.budgetAt, null)
})

test('past the budget: said in words, both marks set', () => {
  assert.deepEqual(bar(50), { label: '50 of 20 min, 30 over estimate, past 40 min budget', state: 'over-budget', percent: 250, left: 0, over: 30, fill: 100, estimateAt: 40, budgetAt: 80 })
})

test('a budget under the estimate can be passed with time still left', () => {
  const r = bar(15, 20, 10)
  assert.equal(r.label, '15 of 20 min, 5 left, past 10 min budget')
  assert.equal(r.state, 'over-budget')
  assert.equal(r.estimateAt, null)
  assert.equal(r.budgetAt, 50)
})

test('a missing or zero budget only means there is no past-budget state', () => {
  for (const budget of [0, -5, undefined, NaN]) {
    const r = leadTime({ used: 90, estimate: 20, budget } as LeadTimeInput)
    assert.ok(!('na' in r))
    assert.equal(r.label, '90 of 20 min, 70 over estimate')
    assert.equal(r.state, 'over')
    assert.equal(r.budgetAt, null)
  }
})

test('no time used yet is a real 0', () => {
  assert.equal(bar(0).label, '0 of 20 min, 20 left')
  assert.equal(bar(0).fill, 0)
})

test('a goal that is not typed yet shows no time; once typed it does', () => {
  assert.deepEqual(leadTime({ used: 7, estimate: 20, budget: 40, unsent: true }), { na: 'n/a: new goal not sent yet' })
  const sent = leadTime({ used: 7, estimate: 20, budget: 40, unsent: false })
  assert.ok(!('na' in sent))
  assert.equal(sent.label, '7 of 20 min, 13 left')
})

test('what cannot be read is n/a with a reason', () => {
  assert.deepEqual(leadTime(null), { na: 'n/a: no open task' })
  assert.deepEqual(leadTime(undefined), { na: 'n/a: no open task' })
  for (const estimate of [undefined, NaN, Infinity, 0, -1]) {
    assert.deepEqual(leadTime({ used: 5, estimate, budget: 40 } as LeadTimeInput), { na: 'n/a: no estimate for this task' })
  }
  for (const used of [undefined, null, NaN, Infinity, -1]) {
    assert.deepEqual(leadTime({ used, estimate: 20, budget: 40 } as unknown as LeadTimeInput), { na: 'n/a: time used unknown' })
  }
})
