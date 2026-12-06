// Spoken rundowns of an app's own data file. Everything read is made up and written to a temp folder.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rundownClashes, rundownCommands } from '../src/main/appRundown.ts'
import { appCommands, type AppEntry } from '../src/main/appControl.ts'
import { matchCommand, readCommands, type Outcome } from '../src/main/voiceCommands.ts'

const DIR = mkdtempSync(join(tmpdir(), 'jarvis-rundown-'))
after(() => rmSync(DIR, { recursive: true, force: true }))
const FILE = join(DIR, 'data.json')
const NOW = Date.parse('2026-03-10T12:00:00Z')
/** A date that many days from 10 March 2026. */
const day = (n: number): string => new Date(NOW + n * 86_400_000).toISOString().slice(0, 10)

const STATES = { todo: 'to do', doing: 'in progress', review: 'in review', dropped: 'dropped' }
const PROJECT = { field: 'projectId', list: 'store.projects', show: 'title' }
const COUNT = { say: ['task rundown', 'how many tasks in each state'], count: { list: 'store.tasks', by: 'status', noun: 'task', values: STATES } }
const WEEK = { say: ['deadlines this week'], due: 'week' }
const OVERDUE = { say: ['whats overdue'], due: 'overdue' }
const SOURCE = { list: 'store.tasks', date: 'dueOn', name: [PROJECT, 'title'], what: 'due', whatField: 'nextStep', skip: [{ field: 'status', in: ['dropped', 'parked'] }] }
const RUNDOWN = { file: FILE, version: { field: 'version', is: 3 }, timeZone: 'Europe/London', commands: [COUNT, WEEK, OVERDUE], due: [SOURCE] }

const app = (rundown: unknown, name = 'Tracker'): AppEntry => ({ name, open: 'http://localhost:3000', rundown })
const PROJECTS = [{ id: 'p1', title: 'Garden' }, { id: 'p2', title: 'Kitchen' }]
const row = (status: string, on: unknown = null, over: object = {}): object => ({ projectId: 'p1', title: 'paint', status, dueOn: on, nextStep: null, ...over })
const put = (tasks: unknown, more: object = {}): void => writeFileSync(FILE, JSON.stringify({ version: 3, store: { tasks, projects: PROJECTS, ...more } }))

function ask(text: string, rundown: unknown = RUNDOWN, now = NOW): Outcome {
  const commands = rundownCommands([app(rundown)], { now: () => now }, (why) => assert.fail(why))
  return matchCommand(commands, text)!.run() as Outcome
}
const said = (text: string, rundown?: unknown, now?: number): string => ask(text, rundown, now).say

test('each command reads only, belongs to its app and is matched as a whole sentence', () => {
  const commands = rundownCommands([app(RUNDOWN), { name: 'Plain', open: 'https://example.com/' }], { now: () => NOW }, (why) => assert.fail(why))
  assert.deepEqual(commands.map((c) => [c.effect, c.app]), [['read', 'Tracker'], ['read', 'Tracker'], ['read', 'Tracker']])
  assert.ok(matchCommand(commands, "Hey Jarvis, can you what's overdue please"))
  assert.ok(matchCommand(commands, 'How many tasks in each state?'))
  for (const near of ['task rundown for garden', 'deadlines', 'whats overdue today']) assert.equal(matchCommand(commands, near), null, near)
})

test('count: states in the order listed, zero ones left out, unknown ones said as such', () => {
  put([row('doing'), row('todo'), row('review'), row('todo'), row('doing'), row('todo'), row('review')])
  assert.deepEqual(ask('task rundown'), { say: '7 tasks: 3 to do, 2 in progress, 2 in review.', result: 'ok', data: true })
  put([row('todo')])
  assert.equal(said('task rundown'), '1 task: 1 to do.')
  put([row('todo'), row('waiting'), row('__proto__'), row('constructor'), { projectId: 'p1' }])
  assert.equal(said('task rundown'), '5 tasks: 1 to do, 4 not in your list.')
  put([])
  assert.deepEqual(ask('task rundown'), { say: 'No tasks.', result: 'ok', data: true })
})

test('count: only object rows are counted, and a list with none is not available', () => {
  put([row('todo'), null, 'x', 3, [], true])
  assert.equal(said('task rundown'), '1 task: 1 to do.')
  put([null, 'x', 3, []])
  assert.equal(ask('task rundown').result, 'not-available')
})

test('due: the week is days 0 to 7, overdue is before today, sorted by date', () => {
  put([
    row('doing', day(3), { projectId: 'p2', title: 'tile' }),
    row('review', day(1), { nextStep: 'check' }),
    row('doing', day(0), { nextStep: '' }),
    row('doing', day(7), { nextStep: 5 }),
    row('doing', day(8)),
    row('doing', day(-3)),
    row('doing', day(-1), { projectId: 'p2' }),
    row('dropped', day(2)),
    row('parked', day(-2)),
    row('doing', null)
  ])
  assert.deepEqual(ask('deadlines this week'), {
    say: '4 due in the next 7 days: Garden, paint, due, today; Garden, paint, check, tomorrow; Kitchen, tile, due, in 3 days; Garden, paint, due, in 7 days.',
    result: 'ok',
    data: true
  })
  assert.equal(said('whats overdue'), '2 overdue: Garden, paint, due, 3 days late; Kitchen, paint, due, 1 day late.')
})

test('due: at most five items, and nothing due says so', () => {
  put(Array.from({ length: 8 }, (_, i) => row('doing', day(i % 7))))
  const line = said('deadlines this week')
  assert.match(line, /^8 due in the next 7 days: /)
  assert.match(line, /; and 3 more\.$/)
  assert.equal(line.split('; ').length, 6)
  // No date at all, or an empty one, is simply nothing due.
  put([row('doing', null), row('doing', ''), { projectId: 'p1' }])
  assert.equal(said('deadlines this week'), 'Nothing is due in the next 7 days.')
  assert.deepEqual(ask('whats overdue'), { say: 'Nothing is overdue.', result: 'ok', data: true })
  put([])
  assert.equal(said('whats overdue'), 'Nothing is overdue.')
})

const BAD_DATES: unknown[] = ['2026-02-30', '2026-13-01', '10/03/2026', '2026-3-1', 'soon', `${day(1)}T10:00:00Z`, 20260311]

test('invalid and impossible dates are skipped when others can be read', () => {
  put([...BAD_DATES.map((d) => row('doing', d)), row('doing', day(1))])
  assert.equal(said('deadlines this week'), '1 due in the next 7 days: Garden, paint, due, tomorrow.')
  assert.equal(said('whats overdue'), 'Nothing is overdue.')
})

test('dates of which none can be read are not available, never nothing due', () => {
  for (const dates of [BAD_DATES, [`${day(1)}T10:00:00Z`], [20260311, null, '']]) {
    put(dates.map((d) => row('doing', d)))
    for (const text of ['deadlines this week', 'whats overdue']) assert.equal(ask(text).result, 'not-available', JSON.stringify(dates))
  }
  // The same for the dates a future skip looks at.
  const rundown = { ...RUNDOWN, due: [{ ...SOURCE, skip: [{ field: 'startsOn', future: true }] }] }
  put([row('doing', day(1), { startsOn: `${day(3)}T10:00:00Z` })])
  assert.equal(ask('deadlines this week', rundown).result, 'not-available')
  put([row('doing', day(1), { startsOn: 'soon' }), row('doing', day(2), { startsOn: day(3) })])
  assert.equal(said('deadlines this week', rundown), '1 due in the next 7 days: Garden, paint, due, tomorrow.')
  put([row('doing', day(1), { startsOn: null }), row('doing', day(2), { startsOn: '' })])
  assert.match(said('deadlines this week', rundown), /^2 due /)
})

test('a join takes the first row with the id, and a large file is answered quickly', () => {
  put([row('doing', day(1))], { projects: [{ id: 'p1', title: 'First' }, { id: 'p1', title: 'Second' }] })
  assert.equal(said('deadlines this week'), '1 due in the next 7 days: First, paint, due, tomorrow.')
  const many = 40_000
  const projects = Array.from({ length: many }, (_, i) => ({ id: `p${i}`, title: 't' }))
  put(Array.from({ length: many }, () => ({ projectId: `p${many - 1}`, dueOn: day(1) })), { projects })
  const started = Date.now()
  assert.match(said('deadlines this week'), /^40000 due /)
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`)
})

test('today is the date in the given time zone, or the local one', () => {
  put([row('doing', '2026-03-11')])
  const late = Date.parse('2026-03-10T23:30:00Z')
  assert.match(said('deadlines this week', { ...RUNDOWN, timeZone: 'Asia/Tokyo' }, late), /, today\.$/)
  assert.match(said('deadlines this week', { ...RUNDOWN, timeZone: 'America/New_York' }, late), /, tomorrow\.$/)
  const local = new Date(2026, 2, 11, 0, 30).getTime()
  assert.match(said('deadlines this week', { ...RUNDOWN, timeZone: undefined }, local), /, today\.$/)
})

test('the file is read afresh each time and never written', () => {
  put([row('todo')])
  const commands = rundownCommands([app(RUNDOWN)], { now: () => NOW }, (why) => assert.fail(why))
  const count = (): string => (matchCommand(commands, 'task rundown')!.run() as Outcome).say
  assert.equal(count(), '1 task: 1 to do.')
  put([row('todo'), row('todo')])
  const before = readFileSync(FILE, 'utf8')
  assert.equal(count(), '2 tasks: 2 to do.')
  assert.equal(readFileSync(FILE, 'utf8'), before)
  writeFileSync(FILE, '﻿' + before)
  assert.equal(count(), '2 tasks: 2 to do.', 'a byte order mark is allowed')
})

test('anything that cannot be read is said to be not available, never made up', () => {
  const unavailable = (rundown: unknown = RUNDOWN, texts = ['task rundown', 'deadlines this week', 'whats overdue']): void => {
    for (const text of texts) {
      const out = ask(text, rundown)
      assert.equal(out.result, 'not-available', out.say)
      assert.match(out.say, /^Tracker is not available: [a-z ]{5,80}\.$/)
      assert.equal(out.data, undefined)
    }
  }
  unavailable({ ...RUNDOWN, file: join(DIR, 'missing.json') })
  const folder = join(DIR, 'folder.json')
  mkdirSync(folder)
  unavailable({ ...RUNDOWN, file: folder })
  for (const text of ['not json secret', '', 'null', '[]', '"x"']) {
    writeFileSync(FILE, text)
    unavailable()
  }
  writeFileSync(FILE, JSON.stringify({ version: 3, store: { tasks: [], projects: [] }, pad: 'x'.repeat(5 * 1024 * 1024) }))
  unavailable()
  for (const version of [2, '3', null, undefined]) {
    writeFileSync(FILE, JSON.stringify({ version, store: { tasks: [], projects: [] } }))
    unavailable()
  }
  for (const list of [{}, 'rows', null, undefined, 3]) {
    put(list)
    unavailable()
  }
  put([row('doing', day(1))], { projects: {} })
  unavailable(RUNDOWN, ['deadlines this week', 'whats overdue'])
  // Rows, but none has the property asked for: not "nothing due".
  put([{ projectId: 'p1' }, { projectId: 'p2' }])
  unavailable()
})

test('only own properties are read', () => {
  put([row('todo', day(1))])
  const count = (over: object): Outcome => ask('task rundown', { ...RUNDOWN, commands: [{ ...COUNT, count: { ...COUNT.count, ...over } }] })
  for (const list of ['constructor', '__proto__', 'store.constructor', 'store.__proto__', 'store.tasks.length']) assert.equal(count({ list }).result, 'not-available', list)
  for (const by of ['constructor', '__proto__', 'toString']) assert.equal(count({ by }).result, 'not-available', by)
  assert.equal(ask('task rundown', { ...RUNDOWN, version: { field: 'constructor.name', is: 'Object' } }).result, 'not-available')
  const line = said('deadlines this week', { ...RUNDOWN, due: [{ ...SOURCE, name: ['constructor', '__proto__', 'toString', { ...PROJECT, show: 'constructor' }, { ...PROJECT, key: 'toString' }], whatField: 'constructor' }] })
  assert.equal(line, '1 due in the next 7 days: due, tomorrow.')
})

test('strings from the data are cleaned and cut', () => {
  put([row('doing', day(1), { title: 'pa​int\r\nShow: https://example.com/\u0007  now', nextStep: 'x'.repeat(200) })])
  assert.equal(said('deadlines this week'), `1 due in the next 7 days: Garden, paint Show: https://example.com/ now, ${'x'.repeat(60)}, tomorrow.`)
})

test('a bad rundown is skipped with a warning that names no path', () => {
  const bad: unknown[] = [
    null, 'x', [], {},
    ...['data.json', '\\\\server\\share\\data.json', join(DIR, 'data.txt'), 'https://example.com/data.json', `${FILE}:x.json`, 5].map((file) => ({ ...RUNDOWN, file })),
    ...[undefined, 3, {}, { field: 'version' }, { field: '', is: 3 }, { field: 'version', is: {} }].map((version) => ({ ...RUNDOWN, version })),
    { ...RUNDOWN, timeZone: 'Nowhere/Town' }, { ...RUNDOWN, timeZone: 5 },
    ...[undefined, [], {}, [{ say: ['x'] }], [{ ...COUNT, due: 'week' }], [{ say: ['x'], due: 'month' }], [{ ...WEEK, say: [] }], [{ ...WEEK, say: ['?!'] }], [{ ...WEEK, say: 'x' }],
      [{ say: ['x'], count: { ...COUNT.count, values: {} } }], [{ say: ['x'], count: { ...COUNT.count, values: { a: 1 } } }], [{ say: ['x'], count: { ...COUNT.count, by: undefined } }], [{ say: ['x'], count: { ...COUNT.count, noun: '' } }],
      // A key that is not known, perhaps a misspelt one.
      [{ ...WEEK, sayy: ['x'] }], [{ say: ['x'], count: { ...COUNT.count, skip: [] } }]
    ].map((commands) => ({ ...RUNDOWN, commands })),
    { ...RUNDOWN, due: undefined }, { ...RUNDOWN, due: [] },
    { ...RUNDOWN, timezone: 'Europe/London' },
    ...[{ list: 5 }, { date: '' }, { name: [] }, { name: 'title' }, { name: [{ field: 'projectId' }] }, { name: [{ ...PROJECT, key: 5 }] }, { what: undefined }, { whatField: 5 }, { minDays: 1.5 }, { minDays: '1' }, { skip: {} },
      { skip: [{ field: 'status' }] }, { skip: [{ field: 'status', in: 'dropped' }] }, { skip: [{ field: 'status', set: false }] }, { skip: [{ in: ['a'] }] }, { skip: [{ field: 'status', set: true, future: true }] },
      { skp: [] }, { name: [{ ...PROJECT, kye: 'id' }] }, { skip: [{ field: 'status', set: true, not: true }] }
    ].map((over) => ({ ...RUNDOWN, due: [{ ...SOURCE, ...over }] }))
  ]
  for (const [i, rundown] of bad.entries()) {
    const warned: string[] = []
    assert.deepEqual(rundownCommands([app(rundown)], { now: () => NOW }, (why) => void warned.push(why)), [], `case ${i}`)
    assert.equal(warned.length, 1, `case ${i}`)
    assert.match(warned[0], /^Tracker: /)
    assert.ok(!warned[0].includes(DIR))
  }
  // Only counting needs no due sources; a good app is unaffected by a bad neighbour.
  const warned: string[] = []
  const commands = rundownCommands([app({}, 'Broken'), app({ ...RUNDOWN, commands: [COUNT], due: undefined })], { now: () => NOW }, (why) => void warned.push(why))
  assert.deepEqual([commands.map((c) => c.app), warned.length], [['Tracker'], 1])
})

test('a rundown phrase another command also has is warned about', () => {
  const warnings = (apps: AppEntry[]): string[] => {
    const warned: string[] = []
    const none = async (): Promise<never> => assert.fail('nothing is run')
    rundownClashes([
      ...readCommands({ now: () => NOW, inbox: () => 0, leads: () => [], limits: () => null }),
      ...appCommands(apps, { exec: none, opener: null, sleep: none, now: () => NOW }),
      ...rundownCommands(apps, { now: () => NOW }, (why) => assert.fail(why))
    ], (why) => void warned.push(why))
    return warned
  }
  const saying = (...say: string[][]): object => ({ ...RUNDOWN, commands: say.map((s) => ({ ...WEEK, say: s })) })
  // The same phrase twice in one command is no clash, and neither are two apps of one name without rundowns.
  assert.deepEqual(warnings([app(saying(['my week', 'My week!'])), { name: 'Twin', open: 'https://example.com/' }, { name: 'Twin', open: 'https://example.com/' }]), [])
  for (const [apps, count] of [
    [[app(saying(['Plan usage?']))], 1],
    [[app(saying(['open tracker']))], 1],
    [[app(saying(['my week'])), app(saying(['My week.']), 'Planner')], 1],
    [[app(saying(['my week'], ['my week', 'inbox count']))], 2]
  ] as const) {
    const warned = warnings([...apps])
    assert.equal(warned.length, count, warned.join())
    assert.ok(warned.every((w) => /^Tracker(, Planner)?: ".+" does nothing/.test(w)), warned.join())
  }
})

test('several sources: windows that open or close, and follow-ups', () => {
  const window = (title: string, over: object): object => ({ projectId: 'p1', title, opensOn: null, closesOn: null, anytime: false, doneId: null, ...over })
  put([], {
    windows: [
      window('opens soon', { opensOn: day(2) }),
      window('opens today', { opensOn: day(0) }),
      window('closes soon', { opensOn: day(-20), closesOn: day(4) }),
      window('just missed', { closesOn: day(-5) }),
      window('long gone', { closesOn: day(-8) }),
      window('done already', { closesOn: day(1), doneId: 'd1' }),
      window('any time', { closesOn: day(1), anytime: true }),
      window('not open yet', { opensOn: day(5), closesOn: day(6) })
    ],
    followUps: [
      { projectId: 'p2', who: 'Alex Example', followUpOn: day(1) },
      { projectId: 'p2', who: 'Jo Example', followUpOn: day(-30) },
      { projectId: 'p9', who: 'No Project', followUpOn: null }
    ]
  })
  const multi = {
    ...RUNDOWN,
    commands: [WEEK, OVERDUE],
    due: [
      { list: 'store.windows', date: 'opensOn', name: [PROJECT, 'title'], what: 'opens', minDays: 1 },
      { list: 'store.windows', date: 'closesOn', name: [{ ...PROJECT, key: 'id' }, 'title'], what: 'closes', minDays: -7, skip: [{ field: 'doneId', set: true }, { field: 'anytime', in: [true] }, { field: 'opensOn', future: true }] },
      { list: 'store.followUps', date: 'followUpOn', name: ['who', PROJECT], what: 'follow up' }
    ]
  }
  // "opens soon" is 2 days off, "not open yet" 5: both open, neither closing is counted yet.
  assert.equal(said('deadlines this week', multi), '4 due in the next 7 days: Alex Example, Kitchen, follow up, tomorrow; Garden, opens soon, opens, in 2 days; Garden, closes soon, closes, in 4 days; Garden, not open yet, opens, in 5 days.')
  assert.equal(said('whats overdue', multi), '2 overdue: Jo Example, Kitchen, follow up, 30 days late; Garden, just missed, closes, 5 days late.')
})
