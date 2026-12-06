import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STALE_MS } from '../src/main/fit.ts'
import { forecast, type ForecastInput, type Usage } from '../src/main/forecast.ts'
import type { RunProject, RunTask } from '../src/main/run.ts'

const MIN = 60_000
const NOW = new Date(2026, 10, 30, 15, 29).getTime()
const hhmm = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

const task = (id: string, minutes: number, over: Partial<RunTask> = {}): RunTask => ({ id, title: `task ${id}`, minutes, tokens: 1000, after: [], approvedBy: 'user', ...over })
const project = (name: string, priority: number, tasks: RunTask[]): RunProject => ({ project: name, goal: 'g', limits: [], worthwhile: [], decisions: [], priority, tasks })
/** Ratio 1 everywhere, so the sums are plain. */
const flatSpread = { n: 10, p10: 1, median: 1, p90: 1 }
const nov = { n: 40, p10: 0.22, median: 0.6, p90: 1.96 }
/** 1000 tokens per 1%: 20k left in this window, 80k in each later one. */
const usage = (over: Partial<Usage> = {}): Usage => ({ fivePct: 60, fiveResets: NOW + 120 * MIN, weekPct: 10, weekResets: null, readingAt: NOW, perPct: 1000, perPctWeek: 100_000, ceilingFive: 80, ceilingWeek: 90, ...over })
const input = (projects: RunProject[], over: Partial<ForecastInput> = {}): ForecastInput => ({ now: NOW, projects, minutes: flatSpread, tokenRatio: 1, usage: usage(), ...over })
const length = (i: ForecastInput): number => Math.round(forecast(i).numbers!.low)

test('projects run side by side and each is as long as its critical path', () => {
  const diamond = project('Alpha', 1, [task('a', 10), task('b', 30, { after: ['a'] }), task('c', 5, { after: ['a'] }), task('d', 10, { after: ['b', 'c'] })])
  const f = forecast(input([diamond, project('Beta', 2, [task('x', 40)])]))
  assert.equal(Math.round(f.numbers!.low), 50)
  assert.equal(f.numbers!.sure, 50)
  assert.equal(f.line, '50–50 min of agreed work across 2 projects, at least 50 min sure; no stop predicted.')
  assert.deepEqual(f.notes, [])
})

test('when the 5-hour window runs out everything waits for the reset, and again in later windows', () => {
  // 100k tokens over 100 min: the 20k left lasts 20 min, then wait to minute 120 and run the other 80k.
  const f = forecast(input([project('Alpha', 1, [task('a', 100, { tokens: 100_000 })])]))
  assert.equal(Math.round(f.numbers!.high), 200)
  assert.deepEqual(f.numbers!.firstStop, { kind: 'five', at: NOW + 20 * MIN })
  assert.equal(f.numbers!.sure, 20)
  // All projects pause together: the second one's later task moves by the same wait.
  const both = [project('Alpha', 1, [task('a', 100, { tokens: 99_000 })]), project('Beta', 2, [task('b', 50, { tokens: 500 }), task('c', 60, { tokens: 500, after: ['b'] })])]
  assert.equal(length(input(both)), 210)
  assert.ok(f.line.includes(`first likely stop: the 5-hour usage limit at ${hhmm(f.numbers!.firstStop!.at)}`), f.line)
  // 200k over 200 min: 20k, wait to 120, 80k, wait to 420, 80k, wait to 720, 20k.
  assert.equal(length(input([project('Alpha', 1, [task('a', 200, { tokens: 200_000 })])])), 740)
  // The token ratio scales what is used: half the tokens fit after one wait.
  assert.equal(length(input([project('Alpha', 1, [task('a', 100, { tokens: 100_000 })])], { tokenRatio: 0.2 })), 100)
})

test('a window that resets while there is still room causes no wait', () => {
  const f = forecast(input([project('Alpha', 1, [task('a', 100, { tokens: 50_000 })])], { usage: usage({ fivePct: 40, fiveResets: NOW + 30 * MIN }) }))
  assert.equal(Math.round(f.numbers!.high), 100)
  assert.equal(f.numbers!.firstStop, null)
})

test('weekly room smaller than the work is a stop where it runs out, and the work does not finish', () => {
  const f = forecast(input([project('Alpha', 1, [task('a', 100, { tokens: 10_000 })])], { usage: usage({ weekPct: 88, perPctWeek: 2000 }) }))
  assert.deepEqual(f.numbers!.firstStop, { kind: 'week', at: NOW + 40 * MIN })
  assert.equal(f.numbers!.sure, 40)
  assert.equal(f.numbers!.finishesThisWeek, false)
  assert.ok(f.line.endsWith(`the weekly usage limit at ${hhmm(NOW + 40 * MIN)}; the work does not finish before the weekly reset.`), f.line)
})

test('a missing or stale reading or an unlearned rate counts no waits and says so', () => {
  const heavy = [project('Alpha', 1, [task('a', 100, { tokens: 1_000_000 })])]
  for (const [over, note] of [
    [{ readingAt: null }, /no plan reading/],
    [{ readingAt: NOW - STALE_MS - 1 }, /too old/]
  ] as [Partial<Usage>, RegExp][]) {
    const f = forecast(input(heavy, { usage: usage(over) }))
    assert.equal(f.numbers!.firstStop, null)
    assert.equal(Math.round(f.numbers!.high), 100)
    assert.match(f.notes.join(' '), note)
  }
  const noFive = forecast(input(heavy, { usage: usage({ perPct: null, perPctWeek: 1000 }) }))
  assert.equal(noFive.numbers!.firstStop?.kind, 'week')
  assert.equal(Math.round(noFive.numbers!.high), 100)
  assert.match(noFive.notes.join(' '), /5-hour limit is not counted/)
  const noWeek = forecast(input(heavy, { usage: usage({ perPct: null, perPctWeek: null }) }))
  assert.equal(noWeek.numbers!.firstStop, null)
  assert.match(noWeek.notes.join(' '), /weekly limit is not counted/)
})

const unknownSure = 'sure time n/a (SURE-LIMITS-UNKNOWN): plan limits could not be read'

test('sure time is n/a whenever a limit cannot be worked out, unless a stop is at the very start', () => {
  const work = [project('Alpha', 1, [task('a', 30)])]
  for (const over of [{ readingAt: null }, { readingAt: NOW - STALE_MS - 1 }, { fiveResets: NOW }, { fivePct: null }, { weekPct: null }, { perPct: null }, { perPct: null, perPctWeek: null }, { weekResets: NOW - 1 }] as Partial<Usage>[]) {
    const f = forecast(input(work, { usage: usage(over) }))
    assert.ok(f.line.includes(`, ${unknownSure}; `), `${JSON.stringify(over)} ${f.line}`)
    assert.ok(f.line.startsWith('30–30 min'), f.line)
  }
  const stuck = forecast(input([project('Alpha', 1, [task('a', 30, { needs: 'a press' })])], { usage: usage({ readingAt: null }) }))
  assert.equal(stuck.numbers!.sure, 0)
})

test('a reserve line already passed is a stop at the start without any rate', () => {
  const work = [project('Alpha', 1, [task('a', 30)])]
  const five = forecast(input(work, { tokenRatio: 0, usage: usage({ fivePct: 80, perPct: null }) }))
  assert.deepEqual(five.numbers!.firstStop, { kind: 'five', at: NOW })
  assert.equal(five.numbers!.sure, 0)
  assert.equal(Math.round(five.numbers!.high), 150)
  const week = forecast(input(work, { usage: usage({ weekPct: 90, perPct: null, perPctWeek: null }) }))
  assert.deepEqual(week.numbers!.firstStop, { kind: 'week', at: NOW })
  assert.equal(week.numbers!.sure, 0)
  assert.equal(week.numbers!.finishesThisWeek, false)
})

test('with a weekly reset time the work waits for it and goes on, with no stop if the reset comes first', () => {
  // 2000 tokens a percent: 4000 left, 180,000 in the next week; 10,000 tokens over 100 min.
  const work = [project('Alpha', 1, [task('a', 100, { tokens: 10_000 })])]
  const over = { weekPct: 88, perPctWeek: 2000 }
  const reset = NOW + 3 * 24 * 60 * MIN
  const waits = forecast(input(work, { usage: usage({ ...over, weekResets: reset }) }))
  assert.deepEqual(waits.numbers!.firstStop, { kind: 'week', at: NOW + 40 * MIN })
  assert.equal(Math.round(waits.numbers!.high), 3 * 24 * 60 + 60)
  assert.equal(waits.numbers!.finishesThisWeek, true)
  assert.ok(!waits.line.includes('does not finish'), waits.line)
  const first = forecast(input(work, { usage: usage({ ...over, weekResets: NOW + 30 * MIN }) }))
  assert.equal(first.numbers!.firstStop, null)
  assert.equal(Math.round(first.numbers!.high), 100)
})

test('the weekly rate is never taken as less than the 5-hour rate', () => {
  // 2% of the week left: 20 tokens at the learned weekly rate, 2000 at the 5-hour rate.
  const f = forecast(input([project('Alpha', 1, [task('a', 30, { tokens: 1500 })])], { usage: usage({ weekPct: 88, perPctWeek: 10 }) }))
  assert.equal(f.numbers!.firstStop, null)
  const only = forecast(input([project('Alpha', 1, [task('a', 30)])], { usage: usage({ perPctWeek: null }) }))
  assert.equal(only.numbers!.sure, 30)
})

test('a stop only the fast run hits is the one named', () => {
  // 30k tokens: fast, they are used before the reset in 25 minutes; at the median the window resets in time.
  const work = [project('Alpha', 1, [task('a', 100, { tokens: 30_000 })])]
  const f = forecast(input(work, { minutes: { n: 10, p10: 0.2, median: 1, p90: 1 }, usage: usage({ fiveResets: NOW + 25 * MIN }) }))
  assert.equal(f.numbers!.firstStop?.kind, 'five')
  assert.equal(f.numbers!.sure, 13)
  assert.ok(f.line.includes('first likely stop: the 5-hour usage limit'), f.line)
})

test('anything under an hour reads in minutes beside hours', () => {
  const work = [project('Alpha', 1, [task('a', 59, { needs: undefined }), task('b', 241, { after: ['a'], needs: 'a press' })])]
  assert.ok(forecast(input(work, { minutes: { n: 10, p10: 0.1, median: 1, p90: 1 } })).line.startsWith('30 min–5 h of agreed work across 1 project, at least 5 min sure; '))
  assert.ok(forecast(input(work)).line.startsWith('5–5 h of agreed work across 1 project, at least 59 min sure; '))
})

test('a stop on another day names the weekday', () => {
  const late = new Date(2026, 10, 30, 23, 50).getTime()
  const f = forecast(input([project('Alpha', 1, [task('a', 100, { tokens: 100_000 })])], { now: late, usage: usage({ readingAt: late, fiveResets: late + 120 * MIN }) }))
  assert.ok(f.line.includes(`usage limit at Tue ${hhmm(late + 20 * MIN)}`), f.line)
})

test('windows too small to play out are n/a rather than a hang', () => {
  const f = forecast(input([project('Alpha', 1, [task('a', 10_000, { tokens: 1e9 })])], { usage: usage({ perPct: 0.01, perPctWeek: 1e12 }) }))
  assert.equal(f.numbers, null)
  assert.match(f.line, /^n\/a \(FORECAST-TOO-MANY-WAITS\)/)
})

test('a task that needs the user stops when it is ready, ties going to the lower priority number', () => {
  const needs = (name: string, priority: number): RunProject => project(name, priority, [task('a', 20), task('b', 20, { after: ['a'], needs: `a press for ${name}` })])
  const f = forecast(input([needs('Beta', 2), needs('Alpha', 1)]))
  assert.deepEqual(f.numbers!.firstStop, { kind: 'needs', at: NOW + 20 * MIN, project: 'Alpha', task: 2, title: 'task b', needs: 'a press for Alpha' })
  assert.equal(f.numbers!.sure, 20)
  // The range is the length of all agreed work, stops or not.
  assert.equal(Math.round(f.numbers!.high), 40)
})

test('a long range is given in hours, and sure is rounded down', () => {
  const f = forecast(input([project('Alpha', 1, [task('a', 360), task('b', 359, { after: ['a'], needs: 'a decision.' })])], { minutes: { n: 10, p10: 0.9, median: 1, p90: 1 } }))
  assert.equal(f.line, '11–12 h of agreed work across 1 project, at least 5 h sure; first likely stop: Alpha task 2 (task b) needs a decision.')
})

test('no spread or no task is n/a, and projects without tasks are named', () => {
  const none = forecast(input([project('Alpha', 1, [])]))
  assert.equal(none.numbers, null)
  assert.match(none.line, /^n\/a \(FORECAST-NO-TASKS\)/)
  const unlearned = forecast(input([project('Alpha', 1, [task('a', 10)])], { minutes: null }))
  assert.equal(unlearned.numbers, null)
  assert.match(unlearned.line, /^n\/a \(FORECAST-NO-SPREAD\)/)
  const some = forecast(input([project('Alpha', 1, [task('a', 10)]), project('Beta', 2, [])], { tokenRatio: null }))
  assert.equal(some.numbers!.projects, 1)
  assert.match(some.notes.join(' '), /No tasks agreed for Beta/)
  assert.match(some.notes.join(' '), /ratio 1/)
})

test('30 Nov 10:19: a 30-minute fix and some research is under an hour of sure work', () => {
  const f = forecast(input([project('Alpha', 1, [task('fix', 30)]), project('Beta', 2, [task('research', 60)])], { minutes: nov, now: NOW - 310 * MIN, usage: usage({ readingAt: NOW - 310 * MIN }) }))
  assert.equal(f.numbers!.sure, 13)
  assert.equal(f.line, '13–118 min of agreed work across 2 projects, at least 13 min sure; no stop predicted.')
})

test('30 Nov 15:29: a 95-minute chain whose first task needs a cherry-pick is no sure work at all', () => {
  const chain = [task('a', 40, { title: 'merge the branches', needs: 'a cherry-pick onto main' }), task('b', 30, { after: ['a'] }), task('c', 25, { after: ['b'] })]
  const f = forecast(input([project('Alpha', 1, chain)], { minutes: nov }))
  assert.equal(f.line, '21–186 min of agreed work across 1 project, at least 0 min sure; first likely stop: Alpha task 1 (merge the branches) needs a cherry-pick onto main.')
  assert.equal(f.numbers!.sure, 0)
})
