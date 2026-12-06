import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ForecastInput } from '../src/main/forecast.ts'
import { parsePowercfg, preLeave, sleepWarning, type PreLeave, type Sleep } from '../src/main/preLeave.ts'
import type { RunProject, RunTask } from '../src/main/run.ts'

const NOW = new Date(2026, 10, 30, 15, 29).getTime()
const never: Sleep = { ac: 0, dc: 0 }

test('the sleep warning at run start', () => {
  assert.equal(sleepWarning(never), null)
  assert.equal(sleepWarning({ ac: 1800, dc: 0 }), 'The PC sleeps after 30 min idle on mains.')
  assert.equal(sleepWarning({ ac: 0, dc: 600 }), 'Keep the PC plugged in, as on battery it sleeps after 10 min idle.')
  assert.equal(sleepWarning({ ac: 7200, dc: 600 }), 'The PC sleeps after 2 h idle on mains. Keep the PC plugged in, as on battery it sleeps after 10 min idle.')
  assert.equal(sleepWarning('n/a (SLEEP-UNREADABLE): powercfg could not be run'), 'Sleep setting n/a (SLEEP-UNREADABLE): powercfg could not be run.')
})
const task = (id: string, minutes: number, over: Partial<RunTask> = {}): RunTask => ({ id, title: `task ${id}`, minutes, tokens: 1000, after: [], approvedBy: 'user', ...over })
const project = (name: string, priority: number, tasks: RunTask[]): RunProject => ({ project: name, goal: 'g', limits: [], worthwhile: [], decisions: [], priority, tasks })
/** Ratio 1 and plenty of room, so only the needs stop the work. */
const input = (projects: RunProject[], over: Partial<ForecastInput> = {}): ForecastInput => ({
  now: NOW,
  projects,
  minutes: { n: 10, p10: 1, median: 1, p90: 1 },
  tokenRatio: 1,
  usage: { fivePct: 0, fiveResets: NOW + 300 * 60_000, weekPct: 0, weekResets: null, readingAt: NOW, perPct: 1e6, perPctWeek: 1e7, ceilingFive: 80, ceilingWeek: 90 },
  ...over
})
const check = (hours: number, projects: RunProject[], sleep: Sleep = never, over: Partial<ForecastInput> = {}): PreLeave => {
  const r = preLeave({ hours, input: input(projects, over), sleep })
  assert.ok(!('refused' in r))
  return r
}
const long = [project('Alpha', 1, [task('a', 540)])]

test('enough sure time and no mains sleep is a yes', () => {
  const r = check(8, long)
  assert.equal(r.line, 'Yes: 9 h sure of the 8 h asked.')
  assert.equal(r.shortfall, 0)
  assert.deepEqual(r.decisions, [])
})

test('short: each decision adds on top of those above it, and the input is left alone', () => {
  const projects = [project('Alpha', 1, [task('a', 60), task('b', 60, { after: ['a'], needs: 'a cherry-pick.' }), task('c', 120, { after: ['b'], needs: 'a\npress' })])]
  const before = structuredClone(projects)
  const r = check(8, projects)
  assert.equal(r.line, 'No: 1 h sure of the 8 h asked, 7 h short; first stop is Alpha task 2 needing a cherry-pick.')
  assert.equal(r.shortfall, 420)
  assert.deepEqual(r.decisions.map((d) => [d.task, d.adds, d.alone]), [[2, 60, 60], [3, 120, 0]])
  assert.deepEqual(projects, before)
})

test('two needs at the same moment add nothing until both are answered, in priority order', () => {
  const one = (name: string, priority: number): RunProject => project(name, priority, [task('a', 30), task('b', 90, { after: ['a'], needs: 'a press' })])
  const r = check(8, [one('Beta', 2), one('Alpha', 1)])
  assert.deepEqual(r.decisions.map((d) => [d.project, d.adds, d.alone]), [['Alpha', 0, 0], ['Beta', 90, 0]])
})

test('the largest gain is listed first', () => {
  const r = check(8, [project('Alpha', 1, [task('a', 200, { tokens: 1 }), task('b', 10, { after: ['a'], needs: 'later' })]), project('Beta', 2, [task('x', 20), task('y', 10, { after: ['x'], needs: 'sooner' })])])
  assert.deepEqual(r.decisions.map((d) => [d.needs, d.adds]), [['sooner', 180], ['later', 10]])
})

test('the agreed work running out is said, with the shortfall rounded up', () => {
  assert.equal(check(2, [project('Alpha', 1, [task('a', 50)])]).line, 'No: 50 min sure of the 2 h asked, 1.2 h short; the agreed work runs out.')
})

test('a usage limit is named as the stop', () => {
  const usage = { ...input([]).usage, fivePct: 80 }
  assert.equal(check(1, long, never, { usage }).line, 'No: 0 min sure of the 1 h asked, 1 h short; first stop is the 5-hour usage limit.')
})

test('an unknown sure time cannot say, unless the sleep timer already says no', () => {
  const r = check(8, long, never, { minutes: null })
  assert.match(r.line, /^Cannot say: sure time n\/a \(FORECAST-NO-SPREAD\): .*[^.]\.$/)
  assert.match(String(r.shortfall), /^n\/a \(FORECAST-NO-SPREAD\)/)
  assert.match(check(8, long, { ac: 1800, dc: 0 }, { minutes: null }).line, /^No: sure time n\/a .*; the PC sleeps after 30 min idle on mains\.$/)
  const stuck = check(8, [project('Alpha', 1, [task('a', 10, { needs: 'a press' })])], never, { minutes: null })
  assert.match(String(stuck.decisions[0].adds), /^n\/a \(GAIN-UNKNOWN\)/)
})

test('only a mains timer shorter than the asked hours counts against', () => {
  assert.equal(check(8, long, { ac: 1800, dc: 0 }).line, 'No: 9 h sure of the 8 h asked; the PC sleeps after 30 min idle on mains.')
  assert.match(check(8, long, { ac: 8 * 3600, dc: 0 }).line, /^Yes: /)
  assert.match(check(8, long, { ac: 9 * 3600, dc: 0 }).line, /^Yes: /)
  assert.equal(check(8, long, { ac: 0, dc: 600 }).line, 'Yes: 9 h sure of the 8 h asked; keep it plugged in, as on battery it sleeps after 10 min idle.')
  assert.equal(check(8, long, 'n/a (SLEEP-UNREADABLE): powercfg could not be run').line, 'Cannot say: 9 h sure of the 8 h asked; sleep setting n/a (SLEEP-UNREADABLE): powercfg could not be run.')
  assert.match(check(10, long, 'n/a (SLEEP-UNREADABLE): no').line, /^No: /)
})

test('powercfg output gives the last two figures as mains and battery, in any language', () => {
  const out = [
    'Power Scheme GUID: 00000000-0000-0000-0000-000000000000  (Balanced)',
    '  Subgroup GUID: 238c9fa8-0aad-41ed-83f4-97be242c8f20  (Sleep)',
    '      Minimum Possible Setting: 0x00000000',
    '      Maximum Possible Setting: 0xffffffff',
    '      Possible Settings increment: 0x00000001',
    '    Current AC Power Setting Index: 0x00000708',
    '    Current DC Power Setting Index: 0x00000384'
  ].join('\r\n')
  assert.deepEqual(parsePowercfg(out), { ac: 1800, dc: 900 })
  for (const bad of ['', 'Zugriff verweigert', 'only 0x00000001']) assert.match(String(parsePowercfg(bad)), /^n\/a \(SLEEP-UNREADABLE\): /)
})

test('hours out of range are refused', () => {
  for (const hours of [0, -1, 169, NaN, Infinity]) assert.ok('refused' in preLeave({ hours, input: input(long), sleep: never }), String(hours))
  assert.ok(!('refused' in preLeave({ hours: 168, input: input(long), sleep: never })))
})
