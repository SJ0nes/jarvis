import { test } from 'node:test'
import assert from 'node:assert/strict'
import { weekPace } from '../src/main/weekPace.ts'

// Local times, so the midnight is the same in any time zone.
const at = (day: number, hour: number): number => new Date(2026, 0, day, hour).getTime()
const resetsAt = at(9, 9)

test('the window starts a week before the reset; the first day allows its share to midnight', () => {
  const p = weekPace({ usedPct: 3, resetsAt }, at(2, 10))
  assert.ok(!('na' in p))
  // 15 hours (to the midnight after the window opened) of 168.
  assert.ok(Math.abs(p.allowedPct - (15 / 168) * 100) < 1e-9)
  assert.equal(p.usedPct, 3)
})

test('unused days carry over: the allowance runs to the end of today, not to now', () => {
  const p = weekPace({ usedPct: 46, resetsAt }, at(5, 12))
  assert.ok(!('na' in p))
  // From the window start (2 Jan 09:00) to 6 Jan 00:00 is 87 hours of 168.
  assert.ok(Math.abs(p.allowedPct - (87 / 168) * 100) < 1e-9)
  assert.equal(p.daysLeft, 3.9)
  assert.equal(p.line, 'Weekly pace: 46% of the week used; up to 52% by the end of today; 3.9 days to the reset.')
})

test('the allowance is capped at the reset: the last day allows the whole week', () => {
  const p = weekPace({ usedPct: 80, resetsAt }, at(9, 2))
  assert.ok(!('na' in p))
  assert.equal(p.allowedPct, 100)
  assert.equal(p.daysLeft, 0.3)
})

test('a reset more than a week ahead never makes the allowance 0, so 0% used never holds', () => {
  // Window start would be 3 Jan 02:00, after the midnight that ends 2 Jan.
  const far = at(10, 2)
  const p = weekPace({ usedPct: 0, resetsAt: far }, at(2, 22))
  assert.ok(!('na' in p))
  assert.ok(Math.abs(p.allowedPct - (2 / 168) * 100) < 1e-9)
  assert.ok(p.usedPct < p.allowedPct)
  const over = weekPace({ usedPct: 130, resetsAt }, at(5, 12))
  assert.ok(!('na' in over))
  assert.ok(over.usedPct >= over.allowedPct)
  assert.equal(over.line, 'Weekly pace: 130% of the week used; up to 52% by the end of today; 3.9 days to the reset.')
})

test('no reading, no reset time, or a window already over is n/a with a reason', () => {
  for (const [week, now] of [[null, at(5, 12)], [{ usedPct: 10, resetsAt: null }, at(5, 12)], [{ usedPct: 10, resetsAt }, resetsAt], [{ usedPct: 10, resetsAt }, at(10, 1)]] as const) {
    const p = weekPace(week, now)
    assert.ok('na' in p)
    assert.match(p.na, /^n\/a \(WEEK-PACE-NA\): .+/)
  }
})
