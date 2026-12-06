// The review's measures of unattended runs (A11), from made-up log lines.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countDay, EVENT_MEASURES, type DayLogs, type Unattended } from '../src/main/reviewCounts.ts'

const DAY = '2026-11-30'
const NOW = Date.parse('2026-11-30T20:00:00Z')
const at = (hm: string, day = DAY): string => `${day}T${hm}:00.000Z`
const RUN = at('10:00')
const ev = (hm: string, kind: string, o: object = {}): object => ({ at: at(hm), kind, ...o })
const inRun = (hm: string, kind: string, o: object = {}): object => ev(hm, kind, { run: RUN, ...o })
const logs = (events: object[]): DayLogs => ({ events: events.map((e) => JSON.stringify(e)).join('\n'), tasks: '', ledger: '', actions: '', refusals: '', answers: '' })
const count = (events: object[]): Unattended => {
  const u = countDay(DAY, logs(events), NOW).unattended
  assert.ok(typeof u !== 'string', String(u))
  return u
}
const forecast = (o: object = {}): object => ev('09:00', 'forecast', { low: 60, high: 120, sure: null, firstStop: { kind: 'needs', at: at('10:30'), project: 'Demo', task: 2 }, ...o })
const start = inRun('10:00', 'run-start')
const park = inRun('10:45', 'parked', { project: 'Demo' })
const ended = (notDone = 0): object => inRun('11:30', 'run-end', { minutes: 90, notDone })

// A kind missing from the table is a type error, so `npm run check` fails at its typecheck step.
test('every event kind names a measure the review has, or says why not', () => {
  const counts = countDay(DAY, logs([]), NOW)
  for (const [kind, entry] of Object.entries(EVENT_MEASURES))
    assert.ok('why' in entry ? entry.why.trim() : entry.measure in counts, kind)
})

test('prompts and parks per run, flagged above 0; time parked is n/a', () => {
  const [r] = count([start, inRun('10:10', 'prompt-shown'), park, ended()]).runs
  assert.deepEqual([r.open, r.prompts, r.flagged, r.parked], [false, 1, true, 1])
  assert.match(r.parkedMinutes, /^n\/a \(NO-SOURCE\)/)
  const [quiet] = count([start, ended()]).runs
  assert.deepEqual([quiet.prompts, quiet.flagged, quiet.parked], [0, false, 0])
  assert.match(String(count([park]).runs[0].prompts), /NO-RUN-START/)
})

test('hung restarts per run: stopped, carried on, and handed to the Director', () => {
  const hung = (hm: string, step: string): object => inRun(hm, 'hung-restart', { lead: 'a', step, minutes: 11 })
  const [r] = count([start, hung('10:20', 'escape'), hung('10:21', 'carry-on'), hung('10:40', 'hung-again'), ended()]).runs
  assert.deepEqual(r.hung, { stopped: 1, carriedOn: 1, toldDirector: 1 })
  assert.match(String(count([hung('10:20', 'escape')]).runs[0].hung), /NO-RUN-START/)
})

test('forecast range and predicted first stop against what happened', () => {
  const [r] = count([forecast(), start, park, ended()]).runs
  assert.deepEqual(r.forecast, { low: 60, high: 120, actual: 90, within: true })
  assert.ok(typeof r.firstStop !== 'string')
  assert.equal(r.firstStop.lateMinutes, 15)
  const [short] = count([forecast(), start, ended(1)]).runs
  assert.ok(typeof short.forecast !== 'string')
  assert.match(String(short.forecast.within), /NOT-ALL-DONE/)
  assert.ok(typeof short.firstStop !== 'string')
  assert.match(String(short.firstStop.lateMinutes), /NO-STOP-RECORDED/)
  assert.match(String(count([start]).runs[0].forecast), /NO-FORECAST/)
  assert.equal(count([forecast({ low: null, high: null, why: 'n/a (X): y' }), start]).runs[0].forecast, 'n/a (X): y')
})

test('a run still open is not counted as finished, even when it ends after the day', () => {
  const later = { at: at('09:00', '2026-12-01'), kind: 'run-end', run: RUN, minutes: 1380, notDone: 0 }
  const u = countDay(DAY, logs([forecast(), start, later]), Date.parse(at('12:00', '2026-12-01'))).unattended
  assert.ok(typeof u !== 'string')
  assert.equal(u.runs[0].open, true)
  const f = u.runs[0].forecast
  assert.ok(typeof f !== 'string')
  assert.match(String(f.actual), /RUN-OPEN/)
})

test("a forecast made during the previous run is not the next one's", () => {
  const next = at('12:00')
  const { runs } = count([start, forecast({ at: at('11:00') }), ended(), { at: next, kind: 'run-start', run: next }])
  assert.match(String(runs[1].forecast), /NO-FORECAST/)
  assert.match(String(count([start]).idle), /NONE-RECORDED/)
})

test('idle stretches, added tasks and to-dos, with n/a where there is nothing to read', () => {
  const u = count([
    start,
    ev('10:20', 'idle-runnable', { lead: 'a', minutes: 3.5 }),
    ev('10:40', 'idle-runnable', { lead: 'a', minutes: 2 }),
    ev('10:41', 'added-task', { task: 'c' }),
    ev('10:42', 'todo-added'),
    ev('10:43', 'todo-done', { addedAt: at('10:43', '2026-11-28') })
  ])
  assert.deepEqual(u.idle, { stretches: 2, minutes: 5.5 })
  assert.equal(u.addedTasks, 1)
  assert.match(u.overturned, /NO-SOURCE/)
  assert.deepEqual(u.todos, { added: 1, done: 1, ageDays: { median: 2, worst: 2 } })
  const none = count([ev('10:00', 'todo-added')])
  assert.match(String(none.idle), /NO-RUN/)
  assert.match(String(none.todos.ageDays.median), /^n\/a/)
  assert.match(String(countDay(DAY, { ...logs([]), events: null }, NOW).unattended), /EVENTS-UNREADABLE/)
})
