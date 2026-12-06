import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { countDay, type DayCounts, type DayLogs } from '../src/main/reviewCounts.ts'

process.env.TZ = 'UTC'

const DAY = '2026-11-30'
const NOW = Date.parse('2026-11-30T15:00:00Z')
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', 'review-day', `${name}.jsonl`), 'utf8')
// The fixtures start a few seconds into the day's first task, so the rotated files they lack are one early line each.
const real = (): DayLogs => ({ events: null, tasks: fixture('tasks'), ledger: fixture('usage-ledger'), actions: fixture('director-actions'), refusals: fixture('refusals'), answers: fixture('answers'), ledgerOld: '{"t":1795996800000,"src":"other","id":"early"}', refusalsOld: '{"at":0,"lead":"other"}' })

const at = (hm: string, day = DAY): string => `${day}T${hm}:00.000Z`
const ms = (hm: string, day = DAY): number => Date.parse(at(hm, day))
const lines = (...o: object[]): string => o.map((x) => JSON.stringify(x)).join('\n')
const none: DayLogs = { events: null, tasks: '', ledger: '', actions: '', refusals: '', answers: '' }
const ev = (hm: string, kind: string, o: object = {}, day = DAY): object => ({ at: at(hm, day), kind, lead: 'lead-alpha', project: 'Alpha', taskId: 'a-1', ...o })
const state = (hm: string, s: string, why = '', o: object = {}, day = DAY): object => ev(hm, 'lead-state', { state: s, why, ...o }, day)
const action = (hm: string, kind: string, o: object = {}): object => ({ at: ms(hm), project: 'Alpha', lead: 'lead-alpha', kind, what: 'w', why: 'y', alone: true, ...o })
const start = (hm: string, taskId = 'a-1', o: object = {}): object => ({ at: at(hm), kind: 'task-start', taskId, lead: 'lead-alpha', model: 'sonnet', effort: 'medium', estimate: { minutes: 20, tokens: 1000 }, budget: { minutes: 40, tokens: 2000 }, ...o })
const end = (hm: string, taskId = 'a-1', o: object = {}): object => ({ at: at(hm), kind: 'task-end', taskId, lead: 'lead-alpha', project: 'Alpha', outcome: 'done', used: { minutes: 10, tokens: 500 }, ...o })

/** The section, which must not be n/a. */
const got = <K extends keyof DayCounts>(c: DayCounts, k: K): Exclude<DayCounts[K], string> => {
  assert.equal(typeof c[k], 'object', String(c[k]))
  return c[k] as Exclude<DayCounts[K], string>
}
const num = (v: number | string): number => {
  assert.equal(typeof v, 'number', String(v))
  return v as number
}

test('real fixtures: task tokens, helper share and minute ratio', () => {
  const t = got(countDay(DAY, real(), NOW), 'tokens')
  assert.equal(t.tasks.length, 15)
  const task = t.tasks.find((x) => x.taskId === 'lead-beta-1796037379784')!
  assert.equal(task.tokens, 532_620)
  assert.equal(task.helperShare, 259_049 / 532_620)
  assert.deepEqual(task.actual, { tokens: 532_620, minutes: 72 })
  assert.equal(task.minuteRatio, 3.6)
  assert.equal(task.tokenRatio, 532_620 / 320_000)
  assert.deepEqual(task.budget, { minutes: 80, tokens: 640_000 })
  assert.equal(Object.values(task.byModel as Record<string, number>).reduce((a, b) => a + b, 0), 532_620)
  assert.equal(t.top.length, 5)
  assert.ok(num(t.top[0].tokens) >= num(t.top[4].tokens))
  num(t.total.tokens)
  num(t.total.helperShare)
  const running = t.tasks.find((x) => x.lead === 'lead-delta')!
  assert.equal(running.outcome, 'running')
  assert.match(String(running.actual.minutes), /^n\/a \(NO-TASK-END\)/)
  assert.match(String(running.minuteRatio), /^n\/a/)
})

test('real fixtures: delegation counts per model and effort, and per action kind', () => {
  const d = got(countDay(DAY, real(), NOW), 'delegation')
  const groups = d.groups
  assert.ok(typeof groups !== 'string')
  const g = (m: string): (typeof groups)[number] => groups.find((x) => x.model === m)!
  assert.deepEqual([g('opus').tasks, g('sonnet').tasks, g('haiku').tasks], [7, 7, 1])
  assert.deepEqual(g('opus').outcomes, { done: 6, running: 1 })
  assert.deepEqual(g('sonnet').outcomes, { done: 5, redirected: 1, running: 1 })
  assert.equal(g('sonnet').redirected, 1)
  assert.equal(g('opus').redirected, 0)
  assert.equal(g('haiku').extensions, 0)
  assert.equal(g('opus').extensions, 2)
  assert.equal(num(g('opus').nudges) + num(g('sonnet').nudges) + num(g('haiku').nudges), 3) // the fourth nudge is after its lead's task ended
  assert.equal(num(g('opus').refusals) + num(g('sonnet').refusals), 3)
  const a = d.actions
  assert.ok(typeof a !== 'string')
  assert.deepEqual([a.started, a.nudged, a.retasked, a.extended, a.stopped, a.closed, a.answered, a.pushed], [9, 4, 7, 6, 7, 12, 5, 2])
})

test('real fixtures: no events means idle, helpers and monitoring are n/a, and an unreadable log is n/a not 0', () => {
  const c = countDay(DAY, real(), NOW)
  for (const v of [c.idle, c.helpers, c.monitoring, c.eventsFrom]) assert.match(String(v), /^n\/a \(/)
  assert.match(String(countDay(DAY, { ...real(), events: '' }, NOW).idle), /^n\/a \(NO-LEAD-STATE\)/)
  const blind = countDay(DAY, { events: null, tasks: null, ledger: null, actions: null, refusals: null, answers: null }, NOW)
  assert.match(String(blind.tokens), /^n\/a \(/)
  const d = got(blind, 'delegation')
  assert.match(String(d.groups), /^n\/a \(/)
  assert.match(String(d.actions), /^n\/a \(/)
  const noLedger = got(countDay(DAY, { ...real(), ledger: null, actions: null, refusals: null }, NOW), 'tokens')
  assert.match(String(noLedger.tasks[0].tokens), /^n\/a \(/)
  assert.match(String(noLedger.total.tokens), /^n\/a \(/)
})

test('a task older than the ledger keeps is n/a LEDGER-PRUNED, and bad lines are skipped', () => {
  const c = countDay(DAY, { ...none, tasks: `not json\nnull\n${lines(start('10:00'), end('10:10'))}` }, ms('15:00') + 9 * 86_400_000)
  const t = got(c, 'tokens')
  assert.equal(t.tasks.length, 1)
  assert.match(String(t.tasks[0].tokens), /^n\/a \(LEDGER-PRUNED\)/)
})

test('gate events: a goal delay and a report delivery', () => {
  const taskId = 'lead-beta-1796048366119'
  const tasks = lines(
    { at: at('14:19'), kind: 'task-start', taskId, lead: 'lead-beta' },
    { at: '2026-11-30T14:19:40.000Z', kind: 'task-end', taskId, lead: 'lead-beta', outcome: 'done' }
  )
  const c = countDay(DAY, { ...none, events: fixture('gate-events'), tasks }, NOW)
  assert.equal(c.eventsFrom, '2026-11-30T14:19:26.158Z')
  const m = got(c, 'monitoring')
  assert.deepEqual(m.goals, [{ lead: 'lead-beta', taskId, via: 'start', state: 'sent', minutes: 0.1 }])
  assert.deepEqual(m.undelivered, [])
  const tm = m.tasks
  assert.ok(typeof tm !== 'string')
  assert.equal(tm.list[0].reportToDelivered, 0.2)
  assert.equal(tm.list[0].finishToClose, 0.1)
  assert.match(String(tm.list[0].closeToNext), /^n\/a \(NO-NEXT-TASK\)/)
  assert.deepEqual(tm.reportToDelivered, { median: 0.2, worst: 0.2 })
  assert.match(String(tm.closeToNext.median), /^n\/a \(/)
  const idle = got(c, 'idle')
  assert.deepEqual(idle.stretches, [])
  assert.deepEqual(idle.totals, { finished: 0, stuck: 0, helper: 0, guard: 0, user: 0 })
})

test('idle: stretches merge by reason, start the day before, and an open one is kept out of a finished day', () => {
  const events = lines(
    state('23:50', 'idle', 'finished', {}, '2026-11-29'),
    state('00:05', 'idle', 'finished'),
    state('00:20', 'working'),
    state('10:00', 'idle', 'task open'),
    state('10:03', 'idle', 'goal not picked up'),
    state('10:08', 'waiting-guard'),
    state('10:11', 'working'),
    state('12:00', 'waiting-helper')
  )
  const idle = got(countDay(DAY, { ...none, events }, ms('09:00', '2026-12-01')), 'idle')
  assert.deepEqual(idle.stretches.map((s) => [s.reason, s.minutes, s.why]), [['finished', 20, 'finished'], ['stuck', 8, 'task open, goal not picked up']])
  assert.equal(idle.totals.guard, 0)
  assert.equal(idle.totals.helper, 0)
  assert.equal(idle.open.length, 1)
  assert.match(String(idle.open[0].minutes), /^n\/a \(NO-END\)/)
  const running = got(countDay(DAY, { ...none, events }, ms('12:30')), 'idle')
  assert.equal(running.totals.helper, 30)
  assert.equal(running.open[0].minutes, 30)
  assert.equal(running.worst.length, 3)
})

test('overnight: waiting on the user between 23:00 and 07:00 is apart from the totals and the worst', () => {
  const events = lines(state('22:00', 'waiting-user', '', {}, '2026-11-29'), state('08:00', 'working'), state('22:30', 'waiting-user'), state('06:00', 'working', '', {}, '2026-12-01'))
  const idle = got(countDay(DAY, { ...none, events }, ms('09:00', '2026-12-01')), 'idle')
  assert.equal(idle.overnightUser.minutes, 7 * 60 + 60)
  assert.equal(idle.totals.user, 60 + 30)
  assert.deepEqual(idle.worst.map((s) => s.minutes), [60, 30])
})

test('incident 1, retask hung: goal queued and never sent, then stopped, is not-sent with minutes', () => {
  const events = lines(ev('12:36', 'goal-queued', { via: 'retask' }))
  const m = got(countDay(DAY, { ...none, events, actions: lines(action('12:42', 'stopped')) }, NOW), 'monitoring')
  assert.deepEqual(m.goals, [{ lead: 'lead-alpha', taskId: 'a-1', via: 'retask', state: 'not-sent', minutes: 6, until: 'stopped' }])
  const waiting = got(countDay(DAY, { ...none, events }, NOW), 'monitoring')
  assert.deepEqual([waiting.goals[0].minutes, waiting.goals[0].until], [144, 'window-end'])
})

test('incident 2, 20-minute estimate took 72 with a helper past its due: ratio 3.6 and past due', () => {
  const events = lines(
    ev('10:00', 'helper-start', { helper: 'h1', model: 'haiku', due: at('11:00') }),
    ev('11:12', 'helper-end', { helper: 'h1', why: 'done' }),
    ev('13:00', 'helper-start', { helper: 'h2', model: 'haiku', due: at('14:00') })
  )
  const logs = { ...none, events, tasks: lines(start('10:00'), end('11:12', 'a-1', { used: { minutes: 72, tokens: 500 } })) }
  const c = countDay(DAY, logs, NOW)
  assert.equal(got(c, 'tokens').tasks[0].minuteRatio, 3.6)
  const [h1, h2] = got(c, 'helpers')
  assert.deepEqual([h1.minutes, h1.pastDue, h1.overMinutes, h1.running], [72, true, 12, false])
  assert.deepEqual([h2.minutes, h2.pastDue, h2.overMinutes, h2.running], [120, true, 60, true])
  const later = got(countDay(DAY, logs, ms('09:00', '2026-12-01')), 'helpers')[1]
  for (const v of [later.minutes, later.pastDue, later.overMinutes]) assert.match(String(v), /end not recorded/)
})

test('incident 3, two research findings never spoken: reports with no report-delivered are undelivered', () => {
  const events = lines(ev('10:00', 'report', { report: 'r1' }), ev('10:05', 'report', { report: 'r2' }), ev('10:06', 'report', { report: 'r3' }), ev('10:07', 'report-delivered', { report: 'r3', channel: 'desk' }))
  const m = got(countDay(DAY, { ...none, events }, NOW), 'monitoring')
  assert.deepEqual(m.undelivered.map((r) => r.report), ['r1', 'r2'])
  assert.match(m.deliveredMeans, /not heard/)
})

test('incident 4, approval answered yes, never used, and the lead was stopped', () => {
  const events = lines(
    ev('10:00', 'approval-asked', { item: 'q1', keys: ['k'] }),
    ev('10:01', 'approval-decided', { item: 'q1', keys: ['k'], yes: true }),
    ev('10:01', 'approval-unusable', { item: 'q1', keys: ['k'], why: 'not used: x' }),
    ev('10:02', 'approval-decided', { item: 'q2', keys: ['k2'], yes: true }),
    ev('10:03', 'approval-used', { item: 'q2', key: 'k2' }),
    ev('10:04', 'approval-decided', { item: 'q3', keys: ['k3'], yes: false })
  )
  const m = got(countDay(DAY, { ...none, events, actions: lines(action('10:10', 'stopped')) }, NOW), 'monitoring')
  assert.deepEqual(m.approvals, { asked: 1, yes: 2, no: 1, used: 1, unusable: 1, answeredNeverUsed: [{ item: 'q1', lead: 'lead-alpha', stoppedAfter: true }] })
})

test('incident 5, worktree removal damaged node_modules: nothing shows without an incident event, one shows with it', () => {
  const tasks = lines(start('10:00'), end('10:10'))
  const quiet = got(countDay(DAY, { ...none, tasks, events: lines(state('10:00', 'working')) }, NOW), 'monitoring')
  assert.deepEqual(quiet.incidents, [])
  assert.deepEqual(quiet.undelivered, [])
  assert.deepEqual(quiet.goals, [])
  const events = lines(ev('10:09', 'incident', { by: 'lead', text: 'node_modules damaged' }))
  const noted = got(countDay(DAY, { ...none, tasks, events }, NOW), 'monitoring')
  assert.deepEqual(noted.incidents, [{ lead: 'lead-alpha', by: 'lead', text: 'node_modules damaged' }])
})

const row = (hm: string, id: string, o: object = {}): object => ({ t: ms(hm), src: 'lead:alpha', k: 'lead', sid: 's', m: 'm', i: 100, cw: 0, cr: 0, o: 0, tc: 0, id, ...o })
const refused = (hm: string): object => ({ at: ms(hm), lead: 'lead-alpha' })

test('a goal typed and later given up as not picked up is gave-up, not sent', () => {
  const events = lines(ev('10:00', 'goal-queued', { via: 'start' }), ev('10:00', 'goal-sent', { via: 'start' }), ev('10:03', 'goal-gave-up', { via: 'start', why: 'not picked up' }))
  const g = got(countDay(DAY, { ...none, events }, NOW), 'monitoring').goals
  assert.deepEqual(g.map((x) => [x.state, x.minutes]), [['gave-up', 3]])
})

test('delivery is judged on the last report of the task, not the first one delivered', () => {
  const events = lines(ev('10:02', 'report', { report: 'r1' }), ev('10:03', 'report-delivered', { report: 'r1', channel: 'desk' }), ev('10:09', 'report', { report: 'r2' }))
  const t = got(countDay(DAY, { ...none, events, tasks: lines(start('10:00'), end('10:10')) }, NOW), 'monitoring').tasks
  assert.ok(typeof t !== 'string')
  assert.match(String(t.list[0].reportToDelivered), /^n\/a \(NOT-DELIVERED\)/)
})

test('finish to close is n/a when the lead went back to work after its last idle line', () => {
  const events = lines(state('10:00', 'idle', 'task open'), state('10:01', 'working'))
  const t = got(countDay(DAY, { ...none, events, tasks: lines(start('09:00'), end('11:00')) }, NOW), 'monitoring').tasks
  assert.ok(typeof t !== 'string')
  assert.match(String(t.list[0].finishToClose), /^n\/a \(NO-FINISH\)/)
})

test('refusals count across the rotated log, and are n/a when the current one starts after the task and no old one is given', () => {
  const logs = { ...none, tasks: lines(start('10:00'), end('10:10')), refusals: lines(refused('10:05')) }
  const refusals = (o: object): number | string => {
    const g = got(countDay(DAY, { ...logs, ...o }, NOW), 'delegation').groups
    assert.ok(typeof g !== 'string')
    return g[0].refusals
  }
  assert.match(String(refusals({})), /^n\/a \(REFUSALS-NOT-COVERED\)/)
  assert.equal(refusals({ refusalsOld: lines(refused('09:00'), refused('10:02')) }), 2)
})

test('a crash with no exited line: the next start leaves the earlier stretch with an unknown end, not hours of stuck', () => {
  const events = lines(state('10:00', 'idle', 'task open'), state('14:00', 'idle', 'starting', { taskId: 'a-2' }), state('14:01', 'working', '', { taskId: 'a-2' }))
  const idle = got(countDay(DAY, { ...none, events }, NOW), 'idle')
  assert.equal(idle.totals.stuck, 0)
  assert.deepEqual(idle.stretches, [])
  assert.equal(idle.open.length, 1)
  assert.match(String(idle.open[0].minutes), /^n\/a \(END-UNKNOWN\)/)
})

test('after an approval, an exited line is a stop only when the logs say so', () => {
  const yes = ev('10:00', 'approval-decided', { item: 'q1', keys: ['k'], yes: true })
  const exited = state('10:10', 'exited')
  const after = (events: string, tasks = ''): boolean | string => got(countDay(DAY, { ...none, events, tasks }, NOW), 'monitoring').approvals.answeredNeverUsed[0].stoppedAfter
  assert.match(String(after(lines(yes, exited))), /^n\/a \(EXIT-CAUSE-UNKNOWN\)/)
  assert.equal(after(lines(yes, exited), lines(start('09:00'), end('10:10', 'a-1', { outcome: 'stopped' }))), true)
  assert.equal(after(lines(yes, exited), lines(start('09:00'), end('10:10', 'a-1', { outcome: 'exited' }))), false)
  assert.equal(after(lines(yes, exited, ev('10:10', 'approval-unusable', { item: 'q1', keys: ['k'], why: 'not used: lead stopped' }))), true)
  assert.equal(after(lines(yes)), false)
})

test('a task closed as stopped or failed does not say the lead was stopped, or how it exited', () => {
  const yes = ev('10:00', 'approval-decided', { item: 'q1', keys: ['k'], yes: true })
  const exited = state('10:10', 'exited', '', { taskId: null })
  const closed = lines(action('10:05', 'closed'))
  const after = (events: string, outcome: string, actions = closed): boolean | string =>
    got(countDay(DAY, { ...none, events, actions, tasks: lines(start('09:00'), end('10:05', 'a-1', { outcome })) }, NOW), 'monitoring').approvals.answeredNeverUsed[0].stoppedAfter
  assert.equal(after(lines(yes), 'stopped'), false)
  assert.match(String(after(lines(yes, state('10:07', 'working', '', { taskId: null }), exited), 'stopped', '')), /^n\/a \(EXIT-CAUSE-UNKNOWN\)/)
  assert.match(String(after(lines(yes, exited), 'stopped')), /^n\/a \(EXIT-CAUSE-UNKNOWN\)/)
  assert.match(String(after(lines(yes, exited), 'failed')), /^n\/a \(EXIT-CAUSE-UNKNOWN\)/)
  // A panel stop: its task-end, then the exit, and no action.
  assert.equal(after(lines(yes, exited), 'stopped', ''), true)
})

test('a helper from an earlier day with no end is n/a, not running for thousands of minutes', () => {
  const events = lines(ev('10:00', 'helper-start', { helper: 'h1', model: 'haiku', due: at('11:00', '2026-11-26') }, '2026-11-26'), state('10:00', 'working'))
  const [h] = got(countDay(DAY, { ...none, events }, NOW), 'helpers')
  assert.equal(h.running, false)
  for (const v of [h.minutes, h.pastDue, h.overMinutes]) assert.match(String(v), /end not recorded/)
})

test('a task with no end whose lead starts again days later is not redirected, nor ended that day', () => {
  const tasks = lines(start('10:00', 'a-1', { at: at('10:00', '2026-11-26') }), start('11:00', 'a-2'))
  assert.deepEqual(got(countDay(DAY, { ...none, tasks }, NOW), 'tokens').tasks.map((t) => t.taskId), ['a-2'])
  const [old] = got(countDay('2026-11-26', { ...none, tasks }, NOW), 'tokens').tasks
  assert.match(old.outcome, /^n\/a \(NO-TASK-END\)/)
})

test('a task that began before the earliest ledger row is n/a, and the rotated ledger counts', () => {
  const logs = { ...none, tasks: lines(start('10:00'), end('10:10')), ledger: lines(row('10:05', 'b')) }
  assert.match(String(got(countDay(DAY, logs, NOW), 'tokens').tasks[0].tokens), /^n\/a \(LEDGER-NOT-COVERED\)/)
  const both = countDay(DAY, { ...logs, ledgerOld: lines(row('09:00', 'x'), row('10:02', 'a')) }, NOW)
  assert.equal(got(both, 'tokens').tasks[0].tokens, 200)
})

test('day-level stops and restarts count stops that fall in no task', () => {
  const actions = lines(action('10:00', 'stopped'), action('11:00', 'started'), action('12:00', 'stopped', { lead: null }), action('13:00', 'stopped'))
  const d = got(countDay(DAY, { ...none, actions }, NOW), 'delegation')
  assert.deepEqual([d.directorStops, d.directorRestarts], [2, { count: 1, inferred: true }])
  const blind = got(countDay(DAY, { ...none, actions: null }, NOW), 'delegation')
  for (const v of [blind.directorStops, blind.directorRestarts]) assert.match(String(v), /^n\/a \(NO-ACTION-LOG\)/)
})

test('a stopped task followed by a new start for its project is an inferred restart', () => {
  const tasks = lines(start('10:00'), end('10:10', 'a-1', { outcome: 'stopped' }), start('11:00', 'a-2'), end('11:10', 'a-2'))
  const actions = lines(action('10:10', 'stopped'), action('11:00', 'started'), action('11:10', 'closed'), action('11:11', 'stopped'), action('12:00', 'started'))
  const g = got(countDay(DAY, { ...none, tasks, actions }, NOW), 'delegation').groups
  assert.ok(typeof g !== 'string')
  assert.deepEqual([g[0].stopped, g[0].restarts], [1, { count: 1, inferred: true }])
})
