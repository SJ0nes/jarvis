import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STALE_MS } from '../src/main/fit.ts'
import {
  hardStep, loadHold, loadResumed, pauseByUser, queueHeld, reserveLines, reserveText, resetLine, resumedAt, safeToShutDown, stepPlan, typeable, validWind, wakesAtReset, windDownMessage,
  type LeadShut, type Lines, type PlanHold, type Resumed
} from '../src/main/planGuard.ts'
import type { GitFacts } from '../src/main/gitState.ts'

const pair = (l: Lines): number[] => [l.five.soft, l.five.hard, l.week.soft, l.week.hard]

test('reserve lines follow the learned ratio and the number of leads', () => {
  const per = 125_000
  assert.deepEqual(pair(reserveLines({ perPctFive: per, perPctWeek: per, leads: 1 })), [88, 94, 94, 97])
  assert.deepEqual(pair(reserveLines({ perPctFive: per, perPctWeek: per, leads: 3 })), [88, 94, 89, 95])
  assert.equal(reserveLines({ perPctFive: per, perPctWeek: per, leads: 5 }).five.soft, 84)
  assert.equal(reserveLines({ perPctFive: per, perPctWeek: per, leads: 5 }).five.hard, 92)
  // Four leads: (4 x 300k + 200k measured Director cost) / 125k = 11.2, so 12 + 2 lag = 14 below 100.
  assert.equal(reserveLines({ perPctFive: per, perPctWeek: per, leads: 4 }).five.soft, 86)
  // At the rough 112k tokens per 1% the line stays at the 88% ceiling for two leads.
  assert.equal(reserveLines({ perPctFive: 112_000, perPctWeek: 112_000, leads: 2 }).five.soft, 88)
  // Zero leads is treated as one.
  assert.deepEqual(pair(reserveLines({ perPctFive: per, perPctWeek: per, leads: 0 })), [88, 94, 94, 97])
})

test('an unknown ratio gives the fixed lines', () => {
  assert.deepEqual(pair(reserveLines({ perPctFive: null, perPctWeek: null, leads: 2 })), [80, 90, 90, 95])
  assert.deepEqual(pair(reserveLines({ perPctFive: 0, perPctWeek: -1, leads: 2 })), [80, 90, 90, 95])
  assert.match(reserveLines({ perPctFive: null, perPctWeek: null, leads: 2 }).why, /not learned yet/)
})

test('the weekly line uses the larger ratio and is clamped', () => {
  // A polluted weekly ratio of 10k is ignored in favour of the 5-hour 125k.
  assert.equal(reserveLines({ perPctFive: 125_000, perPctWeek: 10_000, leads: 3 }).week.soft, 89)
  // Tiny ratio: reserve is large, so the 5-hour line floors at 70 and the weekly at 85.
  const small = reserveLines({ perPctFive: 20_000, perPctWeek: 20_000, leads: 4 })
  assert.deepEqual(pair(small), [70, 85, 85, 93])
})

test('a set line is the stop line and winding down starts where the user set it, never above it', () => {
  const l = reserveLines({ perPctFive: 125_000, perPctWeek: 125_000, leads: 1, setting: { fivePct: 98, weekPct: 98, weekWindPct: 95 } })
  assert.deepEqual(pair(l), [98, 98, 95, 98])
  assert.deepEqual([l.five.line, l.week.line], [98, 98])
  assert.match(l.why, /5-hour reserve line is 98% \(from your setting; winding down starts at the line\)/)
  assert.match(l.why, /weekly line is 98% \(from your setting; winding down starts at 95%\)/)
  // A wind-down above the line, or not whole, falls back to the line; so does none.
  assert.equal(reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { fivePct: 90, fiveWindPct: 95 } }).five.soft, 90)
  assert.equal(reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { fivePct: 90, fiveWindPct: 80.5 } }).five.soft, 90)
  assert.equal(reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { fivePct: 90, fiveWindPct: 0 } }).five.soft, 90)
  const bad = reserveLines({ perPctFive: 125_000, perPctWeek: 125_000, leads: 1, setting: { fivePct: 40, weekPct: 99 } })
  assert.deepEqual(pair(bad), [88, 94, 94, 97])
  assert.deepEqual([bad.five.line, bad.week.line], [88, 94])
  assert.equal(reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { fivePct: 70.5 } }).five.soft, 80)
})

test('validWind is a whole number from 1 up to the line', () => {
  assert.equal(validWind(99, 98), false)
  assert.equal(validWind(98, 98), true)
  assert.equal(validWind(1, 98), true)
  assert.equal(validWind(0, 98), false)
  assert.equal(validWind(90.5, 98), false)
  assert.equal(validWind('90', 98), false)
})

test('a set wind-down on an unset line applies when it is below the derived line', () => {
  const l = reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { fiveWindPct: 70, weekWindPct: 95 } })
  assert.deepEqual(pair(l), [70, 90, 90, 95])
  assert.deepEqual([l.five.line, l.week.line], [80, 90])
})

test('a set 5-hour line of 98 with wind-down 98 is soft and hard 98; a weekly 95 wind-down holds only at 95', () => {
  const l = reserveLines({ perPctFive: 125_000, perPctWeek: 125_000, leads: 3, setting: { fivePct: 98, fiveWindPct: 98, weekPct: 98, weekWindPct: 95 } })
  assert.deepEqual([l.five.soft, l.five.hard], [98, 98])
  assert.equal(stepPlan(null, input({ fivePct: 97, lines: l })).hold, null)
  assert.notEqual(stepPlan(null, input({ fivePct: 98, lines: l })).hold, null)
  assert.equal(stepPlan(null, input({ weekPct: 94, lines: l })).hold, null)
  assert.equal(stepPlan(null, input({ weekPct: 95, lines: l })).hold?.window, 'week')
})

test('a set line is named in the hold, hard and lift reasons', () => {
  const set = reserveLines({ perPctFive: 125_000, perPctWeek: null, leads: 1, setting: { fivePct: 90, fiveWindPct: 84 } })
  const wording = '84%, where winding down starts so leads stop by the reserve line of 90%'
  assert.equal(reserveText(set.five), wording)
  assert.equal(reserveText({ soft: 80, line: 80 }), 'the reserve line of 80%')
  assert.equal(reserveText({ soft: 80 }), 'the reserve line of 80%')
  const held = stepPlan(null, input({ fivePct: 85, lines: set }))
  assert.deepEqual(held.actions, [{ kind: 'hold', reason: `The 5-hour reading is at 85%, past ${wording}.` }])
  assert.equal(held.hold?.hard, false)
  const hard = stepPlan(held.hold, input({ fivePct: 90, lines: set }))
  assert.deepEqual(hard.actions, [{ kind: 'hard', reason: 'The 5-hour reading is at 90%, at or past the reserve line of 90%.' }])
  const resets = NOW + 3_600_000
  const lifted = stepPlan(held.hold, input({ now: resets + 600_000, fiveResets: resets, fivePct: 9, readingAt: resets + 540_000, lines: set }))
  assert.deepEqual(lifted.actions, [{ kind: 'lift', reason: `The 5-hour limit reset and the reading is now 9%, under ${wording}.` }])
  // A learned line keeps the hard-line wording.
  assert.equal(stepPlan(null, input({ fivePct: 91 })).actions[1].reason, 'The 5-hour reading is at 91%, past the hard line of 90%.')
})

const lines = reserveLines({ perPctFive: null, perPctWeek: null, leads: 1 }) // five 80/90, week 90/95
const NOW = 10 * 3_600_000
const input = (o: Partial<Parameters<typeof stepPlan>[1]> = {}): Parameters<typeof stepPlan>[1] => ({
  now: NOW, fivePct: 50, fiveResets: NOW + 3_600_000, weekPct: 30, readingAt: NOW - 60_000, lines, ...o
})

test('a reading past the soft line starts a hold and names the reading and the line', () => {
  const r = stepPlan(null, input({ fivePct: 82 }))
  assert.equal(r.hold?.by, 'reserve')
  assert.equal(r.hold?.window, 'five')
  assert.equal(r.hold?.resetsAt, NOW + 3_600_000)
  assert.equal(r.hold?.hard, false)
  assert.deepEqual(r.actions, [{ kind: 'hold', reason: 'The 5-hour reading is at 82%, past the reserve line of 80%.' }])
  assert.equal(stepPlan(null, input()).hold, null)
})

test('the weekly window holds with no reset time, and five wins when both are over', () => {
  const w = stepPlan(null, input({ weekPct: 91 }))
  assert.equal(w.hold?.window, 'week')
  assert.equal(w.hold?.resetsAt, null)
  assert.match(w.actions[0].reason, /weekly reading is at 91%, past the reserve line of 90%/)
  assert.equal(stepPlan(null, input({ fivePct: 81, weekPct: 91 })).hold?.window, 'five')
})

test('a reading that is also past the hard line sets hard in the same step', () => {
  const r = stepPlan(null, input({ fivePct: 91 }))
  assert.equal(r.hold?.hard, true)
  assert.deepEqual(r.actions.map((a) => a.kind), ['hold', 'hard'])
})

test('a held hold goes hard once, never lifts, and does not mutate its input', () => {
  const h = stepPlan(null, input({ fivePct: 82 })).hold!
  const frozen = JSON.stringify(h)
  const r = stepPlan(h, input({ fivePct: 92 }))
  assert.equal(r.hold?.hard, true)
  assert.deepEqual(r.actions.map((a) => a.kind), ['hard'])
  assert.equal(JSON.stringify(h), frozen)
  assert.notEqual(r.hold, h)
  // Hard already: no second action. Readings falling back do not lift anything.
  assert.deepEqual(stepPlan(r.hold, input({ fivePct: 93 })).actions, [])
  assert.notEqual(stepPlan(r.hold, input({ fivePct: 10 })).hold, null)
})

test('a user hold also goes hard at the hard line', () => {
  const r = stepPlan(pauseByUser(null, NOW), input({ weekPct: 96 }))
  assert.equal(r.hold?.hard, true)
  assert.equal(r.hold?.by, 'user')
})

test('a stale or missing reading starts nothing', () => {
  assert.equal(stepPlan(null, input({ fivePct: 99, readingAt: null })).hold, null)
  const stale = stepPlan(null, input({ fivePct: 99, readingAt: NOW - STALE_MS - 1 }))
  assert.deepEqual(stale, { hold: null, actions: [], resumed: {} })
  // Exactly at the limit is still usable.
  assert.notEqual(stepPlan(null, input({ fivePct: 99, readingAt: NOW - STALE_MS })).hold, null)
  // Stale: a held hold does not go hard either.
  const h = stepPlan(null, input({ fivePct: 82 })).hold!
  assert.equal(stepPlan(h, input({ fivePct: 99, readingAt: null })).hold?.hard, false)
})

test('the reset is told once, by reset time or by a big drop, and the hold stays', () => {
  const h = stepPlan(null, input({ fivePct: 82 })).hold!
  const early = stepPlan(h, input({ fivePct: 75 }))
  assert.deepEqual(early.actions, [])
  const byClock = stepPlan(h, input({ now: NOW + 3_600_000, fivePct: 75 }))
  assert.deepEqual(byClock.actions.map((a) => a.kind), ['reset'])
  assert.equal(byClock.hold?.resetTold, true)
  assert.notEqual(byClock.hold, null)
  assert.deepEqual(stepPlan(byClock.hold, input({ now: NOW + 3_700_000, fivePct: 5 })).actions, [])
  // A drop to soft - 20 or lower counts too.
  assert.deepEqual(stepPlan(h, input({ fivePct: 60 })).actions.map((a) => a.kind), ['reset'])
  assert.deepEqual(stepPlan(h, input({ fivePct: 61 })).actions, [])
})

test('a passed reset time counts even when the reading is stale', () => {
  const h = stepPlan(null, input({ fivePct: 82 })).hold!
  const r = stepPlan(h, input({ now: NOW + 7_200_000, readingAt: null, fivePct: null }))
  assert.deepEqual(r.actions.map((a) => a.kind), ['reset'])
  // But a stale low percent does not.
  assert.deepEqual(stepPlan(h, input({ readingAt: null, fivePct: 5 })).actions, [])
})

test('a weekly hold resets only by a drop to the line minus 20', () => {
  const h = stepPlan(null, input({ weekPct: 91 })).hold!
  assert.deepEqual(stepPlan(h, input({ now: NOW + 99_000_000, weekPct: 71 })).actions, [])
  assert.deepEqual(stepPlan(h, input({ weekPct: 70 })).actions.map((a) => a.kind), ['reset'])
})

test('a user hold never gets the reset line, but a user pause keeps an existing reserve hold', () => {
  const u = pauseByUser(null, NOW)
  assert.equal(u.by, 'user')
  assert.equal(u.reason, 'Paused by the user.')
  assert.deepEqual(stepPlan(u, input({ now: NOW + 99_000_000, fivePct: 0 })).actions, [])
  const reserve = stepPlan(null, input({ fivePct: 82 })).hold!
  const kept = pauseByUser(reserve, NOW + 5)
  assert.equal(kept.by, 'reserve')
  assert.deepEqual(kept, { ...reserve, userPaused: true })
  assert.notEqual(kept, reserve)
  assert.equal(loadHold(JSON.parse(JSON.stringify(kept)))?.userPaused, true)
  assert.equal(loadHold(JSON.parse(JSON.stringify(reserve)))?.userPaused, undefined)
  assert.equal(queueHeld(null), false)
  assert.equal(queueHeld(u), true)
})

test('a 5-hour reserve hold lifts itself only on a fresh reading taken after the reset that is under the soft line', () => {
  const resets = NOW + 3_600_000
  const h = stepPlan(null, input({ fivePct: 91, fiveResets: resets })).hold!
  const after = (o: Partial<Parameters<typeof stepPlan>[1]> = {}): Parameters<typeof stepPlan>[1] => input({ now: resets + 600_000, fiveResets: resets, fivePct: 9, weekPct: 30, readingAt: resets + 540_000, ...o })
  const r = stepPlan(h, after())
  assert.equal(r.hold, null)
  assert.deepEqual(r.actions.map((a) => a.kind), ['lift'])
  assert.match(r.actions[0].reason, /reset.*9%.*80%/)
  // The clock alone does not lift; neither does a stale reading, one taken before the reset, or one still over the line.
  assert.notEqual(stepPlan(h, after({ readingAt: null, fivePct: null })).hold, null)
  assert.notEqual(stepPlan(h, after({ readingAt: resets - 1 })).hold, null)
  assert.notEqual(stepPlan(h, after({ readingAt: resets })).hold, null)
  assert.notEqual(stepPlan(h, after({ now: resets + 20 * 60_000 + STALE_MS })).hold, null)
  assert.notEqual(stepPlan(h, after({ fivePct: 80 })).hold, null)
  // The old high reading kept as the latest reading does not lift and starts no new hold.
  const old = stepPlan(h, after({ fivePct: 94, readingAt: NOW - 60_000 }))
  assert.equal(old.hold?.by, 'reserve')
  assert.ok(!old.actions.some((a) => a.kind === 'lift' || a.kind === 'hold'))
  // The weekly reading over its line blocks it, and so does a missing weekly reading.
  assert.notEqual(stepPlan(h, after({ weekPct: 91 })).hold, null)
  assert.notEqual(stepPlan(h, after({ weekPct: null })).hold, null)
})

test('the self-lift compares the reading with the current wind-down point, and an old file with a made field loads', () => {
  const resets = NOW + 3_600_000
  const set = reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { fivePct: 90, fiveWindPct: 80, weekPct: 90, weekWindPct: 80 } })
  const h = stepPlan(null, input({ fivePct: 82, fiveResets: resets, lines: set })).hold!
  assert.equal('made' in h, false)
  const after = (o: Partial<Parameters<typeof stepPlan>[1]>): Parameters<typeof stepPlan>[1] => input({ now: resets + 600_000, fiveResets: resets, fivePct: 9, weekPct: 30, readingAt: resets + 540_000, lines: set, ...o })
  assert.notEqual(stepPlan(h, after({ fivePct: 80 })).hold, null)
  assert.equal(stepPlan(h, after({ fivePct: 79 })).hold, null)
  const old = loadHold({ ...JSON.parse(JSON.stringify(h)), made: { five: { soft: 79, line: 90 } } })!
  assert.equal('made' in old, false)
  assert.deepEqual(old, h)
})

test('after a resume a window holds again only at its stop line, until a fresh reading goes under the wind-down point or the point changes', () => {
  const set = (wind: number): Lines => reserveLines({ perPctFive: null, perPctWeek: null, leads: 1, setting: { weekPct: 98, weekWindPct: wind } })
  const l = set(95)
  const at = (weekPct: number, resumed: Resumed, using = l): ReturnType<typeof stepPlan> => stepPlan(null, input({ weekPct, lines: using }), resumed)
  // Resumed with the reading at 95: usable and past the point marks it; 5-hour (soft 80) is not past.
  const marker = resumedAt(l, 50, 95, true, null)
  assert.deepEqual(marker, { week: 95 })
  for (const p of [95, 96, 97]) {
    const r = at(p, marker)
    assert.equal(r.hold, null)
    assert.deepEqual(r.resumed, { week: 95 })
  }
  const stop = at(98, marker)
  assert.equal(stop.hold?.window, 'week')
  assert.match(stop.actions[0].reason, /weekly reading is at 98%, at the stop line of 98%/)
  assert.equal(stop.hold?.hard, true)
  // A fresh reading under the point drops the marker, and 95 holds again.
  const under = at(90, marker)
  assert.deepEqual(under.resumed, {})
  assert.equal(at(95, under.resumed).hold?.window, 'week')
  // A stale reading leaves the marker as it is.
  const stale = stepPlan(null, input({ weekPct: 10, readingAt: NOW - STALE_MS - 1, lines: l }), marker)
  assert.deepEqual(stale.resumed, { week: 95 })
  // The point moving does not matter to the guard (core clears the marker when the user moves it): still only the stop line.
  const moved = at(96, marker, set(96))
  assert.deepEqual(moved.resumed, { week: 95 })
  assert.equal(moved.hold, null)
})

test('a learned line that moves after a resume gives no new hold under the stop line', () => {
  const per = 125_000
  const one = reserveLines({ perPctFive: per, perPctWeek: per, leads: 1 }) // week 94/97
  const three = reserveLines({ perPctFive: per, perPctWeek: per, leads: 3 }) // week 89/95
  const marker = resumedAt(one, 50, 94, true, null)
  assert.deepEqual(marker, { week: 94 })
  const r = stepPlan(null, input({ weekPct: 94, lines: three }), marker)
  assert.equal(r.hold, null)
  assert.deepEqual(r.resumed, { week: 94 })
  assert.equal(stepPlan(null, input({ weekPct: 95, lines: three }), marker).hold?.window, 'week')
})

test('the self-lift measures a window the user resumed past against its stop line', () => {
  const resets = NOW + 3_600_000
  const l = reserveLines({ perPctFive: null, perPctWeek: null, leads: 1 }) // five 80/90, week 90/95
  const h = stepPlan(null, input({ fivePct: 91, fiveResets: resets, lines: l })).hold!
  const after = (o: Partial<Parameters<typeof stepPlan>[1]>): Parameters<typeof stepPlan>[1] => input({ now: resets + 600_000, fiveResets: resets, fivePct: 3, weekPct: 92, readingAt: resets + 540_000, lines: l, ...o })
  assert.notEqual(stepPlan(h, after({}), {}).hold, null)
  const lifted = stepPlan(h, after({}), { week: 90 })
  assert.equal(lifted.hold, null)
  assert.deepEqual(lifted.actions.map((a) => a.kind), ['lift'])
  assert.deepEqual(lifted.resumed, { week: 90 })
  assert.notEqual(stepPlan(h, after({ weekPct: 95 }), { week: 90 }).hold, null)
})

test('a self-lift through a kept 5-hour marker names the stop line, not the wind-down point', () => {
  const resets = NOW + 3_600_000
  const l = reserveLines({ perPctFive: null, perPctWeek: null, leads: 1 })
  const h = stepPlan(null, input({ fivePct: 91, fiveResets: resets, lines: l })).hold!
  const lifted = stepPlan(h, input({ now: resets + 600_000, fiveResets: resets, fivePct: 3, weekPct: 10, readingAt: resets + 540_000, lines: l }), { five: 2 })
  assert.equal(lifted.hold, null)
  assert.equal(lifted.actions[0].reason, `The 5-hour limit reset and the reading is now 3%, under the stop line of ${l.five.hard}%.`)
})

test('resumedAt marks the windows at or past their point on a usable reading, else only the held window', () => {
  const l = reserveLines({ perPctFive: null, perPctWeek: null, leads: 1 }) // five 80/90, week 90/95
  assert.deepEqual(resumedAt(l, 85, 91, true, null), { five: 80, week: 90 })
  assert.deepEqual(resumedAt(l, 85, 10, true, null), { five: 80 })
  assert.deepEqual(resumedAt(l, 10, 10, true, null), {})
  assert.deepEqual(resumedAt(l, null, null, true, null), {})
  const h = stepPlan(null, input({ weekPct: 91 })).hold!
  assert.deepEqual(resumedAt(l, 99, 99, false, h), { week: 90 })
  assert.deepEqual(resumedAt(l, null, null, false, null), {})
  assert.deepEqual(resumedAt(l, null, null, false, pauseByUser(null, NOW)), {})
})

test('loadResumed keeps only finite numbers and treats anything else as none', () => {
  assert.deepEqual(loadResumed({ five: 80, week: 95 }), { five: 80, week: 95 })
  assert.deepEqual(loadResumed({ five: 'x', week: Infinity }), {})
  assert.deepEqual(loadResumed({ five: null, week: 90, extra: 1 }), { week: 90 })
  for (const bad of [null, undefined, 3, 'x', []]) assert.deepEqual(loadResumed(bad), {})
})

test('the hard step records which reading went hard, and a saved hold keeps it', () => {
  const resets = NOW + 3_600_000
  const h = stepPlan(null, input({ fivePct: 82, fiveResets: resets })).hold!
  const byFive = stepPlan(h, input({ fivePct: 95, fiveResets: resets })).hold!
  assert.equal(byFive.hardWindow, 'five')
  // A 5-hour hold hardened by the weekly reading: the 5-hour reset is told, but the window that went hard is the week.
  const byWeek = stepPlan(h, input({ fivePct: 85, weekPct: 98, fiveResets: resets })).hold!
  assert.equal(byWeek.hardWindow, 'week')
  const afterReset = stepPlan(byWeek, input({ now: resets + 600_000, fiveResets: resets, fivePct: 9, weekPct: 98, readingAt: resets + 540_000 })).hold!
  assert.equal(afterReset.resetTold, true)
  assert.notEqual(afterReset.hardWindow, afterReset.window)
  assert.equal(loadHold(JSON.parse(JSON.stringify(byWeek)))?.hardWindow, 'week')
  assert.equal(loadHold(JSON.parse(JSON.stringify(h)))?.hardWindow, undefined)
  // Both readings hard on one step: the weekly one wins.
  assert.equal(stepPlan(h, input({ fivePct: 96, weekPct: 97, fiveResets: resets })).hold!.hardWindow, 'week')
  // Hard by the 5-hour reading first, then the weekly reading passes its hard line later: it becomes 'week'.
  const later = stepPlan(byFive, input({ fivePct: 95, weekPct: 97, fiveResets: resets })).hold!
  assert.equal(later.hardWindow, 'week')
  assert.equal(wakesAtReset(later), false)
  assert.equal(wakesAtReset(byFive), true)
})

test('only a 5-hour hold the weekly reading took hard stays quiet at its reset', () => {
  const base: PlanHold = { by: 'reserve', at: NOW, reason: 'r', window: 'five', resetsAt: NOW, hard: true, wound: [], interrupted: [], resetTold: false }
  assert.equal(wakesAtReset({ ...base, hardWindow: 'week' }), false)
  assert.match(resetLine({ ...base, hardWindow: 'week' }, []), /weekly limit has not reset/)
  // A weekly hold hardened by the 5-hour reading: that limit reset long before, so the weekly reset wakes.
  assert.equal(wakesAtReset({ ...base, window: 'week', resetsAt: null, hardWindow: 'five' }), true)
  assert.doesNotMatch(resetLine({ ...base, window: 'week', resetsAt: null, hardWindow: 'five' }, []), /has not reset/)
  // A hard hold saved by an older build, with no window recorded, wakes as it did before.
  assert.equal(wakesAtReset(base), true)
  assert.doesNotMatch(resetLine(base, []), /has not reset/)
})

test('a user pause, a weekly hold and a user hold never lift themselves', () => {
  const resets = NOW + 3_600_000
  const late = input({ now: resets + 600_000, fiveResets: resets, fivePct: 9, weekPct: 30, readingAt: resets + 540_000 })
  const h = stepPlan(null, input({ fivePct: 91, fiveResets: resets })).hold!
  assert.notEqual(stepPlan(pauseByUser(h, NOW + 5), late).hold, null)
  const saved = loadHold(JSON.parse(JSON.stringify(pauseByUser(h, NOW + 5))))
  assert.notEqual(stepPlan(saved, late).hold, null)
  assert.notEqual(stepPlan(stepPlan(null, input({ weekPct: 91 })).hold, late).hold, null)
  assert.notEqual(stepPlan(pauseByUser(null, NOW), late).hold, null)
})

test('loadHold accepts a good file, fills missing arrays, and rejects the rest', () => {
  const good = { by: 'reserve', at: 5, reason: 'r', window: 'five', resetsAt: null, hard: false, wound: [{ lead: 'a', at: 1 }], interrupted: ['b'], resetTold: true }
  assert.deepEqual(loadHold(good), good)
  const bare = loadHold({ by: 'user', at: 5, reason: 'r', window: null, resetsAt: 9, hard: true })
  assert.deepEqual(bare?.wound, [])
  assert.deepEqual(bare?.interrupted, [])
  assert.equal(bare?.resetTold, false)
  for (const bad of [null, undefined, 'x', 3, [], {}, { ...good, by: 'me' }, { ...good, at: 'x' }, { ...good, window: 'day' }, { ...good, hard: 'no' }, { ...good, wound: 'a' }, { ...good, resetsAt: 'x' }])
    assert.equal(loadHold(bad), null)
})

test('typeable refuses every state where typing would do harm', () => {
  const ok = { status: 'idle', firstPromptPending: false, guardPending: false, compacting: false, exited: false }
  assert.deepEqual(typeable(ok), { ok: true })
  assert.deepEqual(typeable({ ...ok, status: 'working' }), { ok: true })
  assert.deepEqual(typeable({ ...ok, firstPromptPending: true }), { ok: false, why: 'its goal has not gone in yet' })
  assert.deepEqual(typeable({ ...ok, compacting: true }), { ok: false, why: 'it is compacting for a new goal' })
  assert.deepEqual(typeable({ ...ok, guardPending: true }), { ok: false, why: 'a refused action waits for approval' })
  assert.deepEqual(typeable({ ...ok, status: 'needs' }), { ok: false, why: 'it is showing a question or dialog' })
  assert.equal(typeable({ ...ok, exited: true }).ok, false)
})

test('the wind-down message says who is speaking and asks for the same careful stop', () => {
  const reserve = stepPlan(null, input({ fivePct: 82 })).hold!
  const m = windDownMessage(reserve, 'The 5-hour reading is at 82%.')
  assert.ok(m.startsWith('[From Jarvis, plan reserve] The 5-hour reading is at 82%.'))
  assert.match(m, /commit; bring docs\/progress\.md up to date.*Start nothing new\. Jarvis will tell you when to carry on\./)
  assert.ok(windDownMessage(pauseByUser(null, NOW), 'x').startsWith('[From the user, via Jarvis: pause everything]'))
  assert.ok(!windDownMessage(pauseByUser(null, NOW), 'x').includes('plan reserve'))
})

test('hardStep interrupts only between tool calls on a lead that can be typed to', () => {
  const f = { atPrompt: false, toolOpen: false, typeable: true, interrupted: false }
  assert.deepEqual(hardStep(f), { do: 'interrupt', why: 'between tool calls' })
  assert.equal(hardStep({ ...f, atPrompt: true }).do, 'leave')
  assert.equal(hardStep({ ...f, atPrompt: true }).why, 'at its prompt')
  assert.equal(hardStep({ ...f, interrupted: true }).why, 'already interrupted once')
  assert.deepEqual(hardStep({ ...f, typeable: false, why: 'it is compacting for a new goal' }), { do: 'leave', why: 'it is compacting for a new goal' })
  assert.match(hardStep({ ...f, atPrompt: null }).why, /state cannot be read/)
  assert.equal(hardStep({ ...f, atPrompt: null }).do, 'leave')
  assert.deepEqual(hardStep({ ...f, toolOpen: true }), { do: 'wait', why: 'a tool is running; Jarvis waits for it to finish' })
  assert.equal(hardStep({ ...f, toolOpen: null }).do, 'leave')
})

const cleanGit: GitFacts = { repo: true, dirty: [], newestDirtyMs: null, headMs: 5000 }
const lead = (o: Partial<LeadShut> = {}): LeadShut => ({ id: 'l1', name: 'Alpha', exited: false, atPrompt: true, running: 0, git: cleanGit, gitAt: 1, ...o })
const dir = { atPrompt: true, running: 0 }

test('safe to shut down: everything idle, committed and read', () => {
  const r = safeToShutDown([lead()], dir, 42)
  assert.equal(r.safe, true)
  assert.equal(r.summary, 'Safe to shut down.')
  assert.equal(r.at, 42)
  assert.deepEqual(r.rows.map((x) => [x.id, x.verdict]), [['l1', 'yes'], ['director', 'yes']])
  const none = safeToShutDown([lead({ exited: true })], dir, 1)
  assert.equal(none.summary, 'Safe to shut down. No leads running.')
  assert.equal(none.rows.length, 1)
})

test('a lead is not safe mid-turn, with helpers running, or with uncommitted changes', () => {
  const r = safeToShutDown([lead({ atPrompt: false, running: 2 })], dir, 1)
  assert.equal(r.safe, false)
  assert.deepEqual(r.rows[0].reasons, ['mid-turn', '2 helper(s) or command(s) still running'])
  assert.equal(r.summary, 'Not safe to shut down: Alpha: mid-turn')
  const dirty: GitFacts = { repo: true, dirty: ['a', 'b', 'c', 'd', 'e'], newestDirtyMs: 9000, headMs: 5000 }
  const d = safeToShutDown([lead({ git: dirty })], dir, 1)
  assert.equal(d.rows[0].verdict, 'no')
  assert.deepEqual(d.rows[0].reasons, ['uncommitted changes since its last commit: a, b, c (+2 more)'])
  const three = safeToShutDown([lead({ git: { ...dirty, dirty: ['a', 'b'] } })], dir, 1)
  assert.deepEqual(three.rows[0].reasons, ['uncommitted changes since its last commit: a, b'])
})

test('dirty files older than the last commit are fine; an unknown time is not', () => {
  const older: GitFacts = { repo: true, dirty: ['x'], newestDirtyMs: 1000, headMs: 5000 }
  assert.equal(safeToShutDown([lead({ git: older })], dir, 1).safe, true)
  assert.equal(safeToShutDown([lead({ git: { ...older, newestDirtyMs: null } })], dir, 1).rows[0].verdict, 'no')
  assert.equal(safeToShutDown([lead({ git: { ...older, headMs: null } })], dir, 1).rows[0].verdict, 'no')
})

test('anything that cannot be read is n/a and counts as not safe', () => {
  const r = safeToShutDown([lead({ atPrompt: null, running: null, git: null })], dir, 1)
  assert.equal(r.rows[0].verdict, 'n/a')
  assert.deepEqual(r.rows[0].reasons, ['state not read', 'helpers not read', 'git not read yet'])
  assert.equal(r.safe, false)
  assert.equal(r.summary, 'Not safe to shut down: Alpha: n/a, state not read')
  assert.deepEqual(safeToShutDown([lead({ git: { ...cleanGit, error: 'timed out' } })], dir, 1).rows[0].reasons, ['git could not be read: timed out'])
  assert.deepEqual(safeToShutDown([lead({ git: { ...cleanGit, repo: false } })], dir, 1).rows[0].reasons, ['not a git repository, so changes cannot be checked'])
  // A "no" outranks an "n/a".
  assert.equal(safeToShutDown([lead({ atPrompt: false, git: null })], dir, 1).rows[0].verdict, 'no')
})

test('the Director row counts mid-turn and background tasks, and joins reasons across rows', () => {
  const r = safeToShutDown([lead({ atPrompt: false })], { atPrompt: false, running: 1 }, 1)
  assert.deepEqual(r.rows[1].reasons, ['mid-turn', '1 background task(s)'])
  assert.equal(r.summary, 'Not safe to shut down: Alpha: mid-turn; Director: mid-turn')
  assert.equal(safeToShutDown([], { atPrompt: null, running: 0 }, 1).rows[0].verdict, 'n/a')
})

test('the reset line names what was stopped, what is still queued, and that nothing restarted', () => {
  const h: PlanHold = { ...stepPlan(null, input({ fivePct: 82 })).hold!, wound: [{ lead: 'alpha', at: 1 }, { lead: 'beta', at: 2 }], interrupted: ['beta'] }
  const s = resetLine(h, ['q1', 'q2'])
  assert.match(s, /^The 5-hour limit has reset\./)
  assert.match(s, /Wound down: alpha, beta\./)
  assert.match(s, /Interrupted: beta\./)
  assert.match(s, /Queued starts still held: q1, q2\./)
  assert.match(s, /Nothing has restarted\. Jarvis lifts the hold itself once a fresh reading after the reset is under the line; you can also say resume/)
  assert.match(resetLine({ ...h, userPaused: true }, []), /Nothing has restarted\. Say resume, press Resume, or send resume on Discord to carry on\.$/)
  assert.match(resetLine({ ...h, window: 'week', resetsAt: null }, []), /Say resume, press Resume, or send resume on Discord to carry on\.$/)
  assert.match(resetLine({ ...h, wound: [], interrupted: [] }, []), /Wound down: none\. Interrupted: none\. Queued starts still held: none\./)
})
