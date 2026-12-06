import { test } from 'node:test'
import assert from 'node:assert/strict'
import { committedFor } from '../src/main/calibration.ts'
import { checkFit, tokensPerPct, type FitInput, type Reading } from '../src/main/fit.ts'

const r = (min: number, pct: number, tokens: number, run = 'a', resets = 1): Reading => ({ at: min * 60_000, run, fivePct: pct, fiveResets: resets, weekPct: 10, tokens })

test('tokens per 1% is learned from steps of 2% or more in one run and window', () => {
  assert.equal(tokensPerPct([r(0, 10, 0), r(5, 11, 50_000)]), null)
  const rs = [r(0, 10, 0), r(5, 12, 200_000), r(10, 15, 500_000), r(15, 17, 700_000)]
  assert.equal(tokensPerPct(rs), 100_000)
  // A new run (token count restarted) or a new window is not paired with the old one.
  assert.equal(tokensPerPct([r(0, 10, 900_000), r(5, 14, 100_000, 'b'), r(10, 2, 200_000, 'b', 2)]), null)
})

const base: FitInput = { now: 10 * 60_000, fivePct: 40, fiveResets: 99 * 60_000, weekPct: 30, readingAt: 9 * 60_000, estimateTokens: 200_000, committedTokens: 0, committedNote: 'none running', learned: null, learnedBasis: '', perPct: 100_000 }

test('a task that fits is started; one that does not is held with the reason', () => {
  assert.equal(checkFit(base).fits, 'yes')
  // 40% used, ceiling 90%: 50% room = 5M tokens. 3M plus 15% is 3.45M, plus 2M committed: too much.
  const no = checkFit({ ...base, estimateTokens: 3_000_000, committedTokens: 2_000_000, committedNote: 'lead-a: est 2M' })
  assert.equal(no.fits, 'no')
  assert.match(no.why, /needs about 55% .*estimate 3M × ratio not learned yet, plain estimate \+ 15% margin.*running leads likely still to use 2M \(lead-a: est 2M\).*only about 50% is left/)
  assert.equal(checkFit({ ...base, fivePct: 92 }).fits, 'no')
  assert.equal(checkFit({ ...base, weekPct: 96 }).fits, 'no')
})

test('the 5-hour reserve line replaces the default ceiling for refusal and room', () => {
  const low = checkFit({ ...base, fivePct: 80, ceilingFive: 78 })
  assert.equal(low.fits, 'no')
  assert.match(low.why, /reserve line of 78%/)
  // 40% used, line 60%: 20% room = 2M tokens; a 3M task no longer fits.
  const tight = checkFit({ ...base, estimateTokens: 3_000_000, ceilingFive: 60 })
  assert.equal(tight.fits, 'no')
  assert.match(tight.why, /only about 20% is left before the reserve line/)
  assert.equal(checkFit({ ...base, fivePct: 92, ceilingFive: 96 }).fits, 'yes')
})

test('the weekly reserve line replaces the default 95', () => {
  const no = checkFit({ ...base, weekPct: 90, ceilingWeek: 89 })
  assert.equal(no.fits, 'no')
  assert.match(no.why, /at or past the reserve line of 89%/)
  assert.equal(checkFit({ ...base, weekPct: 96, ceilingWeek: 97 }).fits, 'yes')
})

test('a set reserve line is named beside the wind-down point', () => {
  const five = checkFit({ ...base, fivePct: 85, ceilingFive: 84, lineFive: 90 })
  assert.equal(five.fits, 'no')
  assert.match(five.why, /at or past 84%, where winding down starts so leads stop by the reserve line of 90%/)
  const week = checkFit({ ...base, weekPct: 85, ceilingWeek: 84, lineWeek: 90 })
  assert.match(week.why, /weekly limit is at 85%, at or past 84%, where winding down starts so leads stop by the reserve line of 90%/)
  const room = checkFit({ ...base, estimateTokens: 6_000_000, ceilingFive: 84, lineFive: 90 })
  assert.match(room.why, /only about 44% is left before 84%, where winding down starts so leads stop by the reserve line of 90%/)
  // A line equal to the ceiling reads as before.
  assert.match(checkFit({ ...base, fivePct: 85, ceilingFive: 84, lineFive: 84 }).why, /at or past the reserve line of 84%/)
})

test('with no fresh reading it cannot tell; before learning, only a big late task is held', () => {
  assert.equal(checkFit({ ...base, readingAt: null }).fits, 'unknown')
  assert.equal(checkFit({ ...base, readingAt: 0, now: 2 * 60 * 60_000 }).fits, 'unknown')
  assert.equal(checkFit({ ...base, perPct: null }).fits, 'yes')
  assert.equal(checkFit({ ...base, perPct: null, fivePct: 75, estimateTokens: 450_000 }).fits, 'no')
})

test('a learned ratio shrinks the need, and the message shows the working', () => {
  // 40% used: 5M room. 3M × 0.4 × 1.15 = 1.38M fits where the plain estimate would not.
  const input = { ...base, estimateTokens: 3_000_000, committedTokens: 3_500_000, learned: 0.4, learnedBasis: 'small sonnet tasks, 8 finished' }
  assert.equal(checkFit(input).fits, 'yes')
  assert.equal(checkFit({ ...input, learned: null }).fits, 'no')
  assert.match(checkFit(input).why, /learned 0.40 from small sonnet tasks, 8 finished/)
  // The floor stops a very low ratio making a task look free.
  assert.match(checkFit({ ...input, learned: 0.01 }).why, /learned 0.25/)
})

test('the 2% over case: running leads reserved by estimate left, not by their whole budget', () => {
  // Old rule: one lead with a 4.2M budget and 365k used reserved 3.8M; a 600k task then missed by 2%.
  // 45% used, ceiling 90%: 45% room = 4.5M. New task 600k padded by half = 0.9M + 3.835M = 4.7M: refused.
  const old = checkFit({ ...base, fivePct: 45, estimateTokens: 600_000, committedTokens: 3_835_000, committedNote: 'old' })
  assert.equal(old.fits, 'no')
  // New rule: the lead's estimate is 2.1M, used 365k, learned 0.58: 1.0M likely still to use, plus 15% margin.
  const c = committedFor([{ id: 'lead-a', estimate: 2_100_000, used: 365_000, ratio: 0.58 }])
  const now = checkFit({ ...base, fivePct: 45, estimateTokens: 600_000, committedTokens: c.tokens, committedNote: c.note })
  assert.equal(now.fits, 'yes')
})
