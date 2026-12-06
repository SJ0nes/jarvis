// The unattended-run events (A10), each from the module that writes it. Everything is in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eventsFile } from '../src/main/events.ts'
import { idleRunnableLog } from '../src/main/leadEvents.ts'
import { runFile, type RunProject, type RunTask } from '../src/main/run.ts'
import { createRunProgress } from '../src/main/runProgress.ts'
import { createRunTools } from '../src/main/runTools.ts'
import { addTodo, dropTodo, markDone } from '../src/main/todos.ts'

const task = (id: string, extra: Partial<RunTask> = {}): RunTask => ({ id, title: `Secret title ${id}`, minutes: 30, tokens: 10_000, after: [], approvedBy: 'user', ...extra })
const added = task('c', { approvedBy: 'director', tokens: 1000, reason: 'noisy', benefit: 'quieter', finishTest: 'no warnings', serves: 'ship', kind: 'fault' })
const project = (tasks: RunTask[]): RunProject => ({ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks })

function setUp(t: { after: (f: () => void) => void }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'jarvis-unattended-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const read = (): Record<string, unknown>[] => readFileSync(eventsFile(dataDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  const usage = { fivePct: null, fiveResets: null, weekPct: null, weekResets: null, readingAt: null, perPct: null, perPctWeek: null, ceilingFive: 80, ceilingWeek: 80 }
  const tools = createRunTools(dataDir, () => ['Demo'], (n) => n, () => ({ now: Date.now(), samples: [], usage }), async () => ({ ac: 0, dc: 0 }))
  let clock = Date.parse('2026-01-05T09:00:00Z')
  const run = createRunProgress({ dataDir, now: () => (clock += 60_000), say: () => {}, fileReport: () => {}, records: () => [] })
  return { dataDir, read, tools, run }
}

test('a save records each new Director-added task once, and a forecast with no figures says why', async (t) => {
  const { read, tools } = setUp(t)
  tools.save([project([task('a'), added])])
  tools.save([project([task('a'), added])])
  tools.forecast()
  await tools.preLeave(2)
  const events = read()
  assert.deepEqual(events.filter((e) => e.kind === 'added-task').map((e) => [e.project, e.task]), [['Demo', 'c']])
  const forecasts = events.filter((e) => e.kind === 'forecast')
  assert.deepEqual(forecasts.map((e) => e.via), ['forecast', 'pre-leave'])
  assert.equal(forecasts[0].low, null)
  assert.match(String(forecasts[0].why), /FORECAST-NO-SPREAD/)
  assert.ok(!JSON.stringify(events).includes('Secret title'))
})

test('run start, park and end are recorded with no lead or task, and runnable follows the marks', (t) => {
  const { read, tools, run } = setUp(t)
  tools.save([project([task('a'), task('b', { after: ['a'] }), task('n', { needs: 'a press' })])])
  assert.equal(run.openId(), null)
  assert.equal(run.runnable('Demo'), false)
  run.start()
  assert.equal(run.runnable('demo'), true)
  assert.equal(run.runnable('Other'), false)
  run.park({ project: 'Demo', action: 'push', reason: 'needs a yes', command: 'git push origin main', next: 'went on' })
  run.taskDone('Demo', 'a', 'failed')
  // b waits on a failed task, and n needs the user.
  assert.equal(run.runnable('Demo'), false)
  run.end('the user is back')
  const events = read()
  assert.deepEqual(events.map((e) => e.kind), ['run-start', 'parked', 'run-end'])
  assert.ok(events.every((e) => !('lead' in e) && !('taskId' in e) && e.run === events[0].run))
  assert.equal(events[0].dailyTokens, null)
  assert.ok(events[0].dailyTokensWhy)
  assert.ok(!('why' in events[1]) && !('why' in events[2]))
  assert.deepEqual([events[2].done, events[2].notDone, events[2].parked], [0, 3, 1])
  assert.ok(!JSON.stringify(events).includes('git push'))
})

test('a run stays open to prompts when its agreement cannot be used', (t) => {
  const { dataDir, tools, run } = setUp(t)
  tools.save([project([task('a')])])
  run.start()
  const id = run.openId()
  assert.ok(id)
  writeFileSync(runFile(dataDir), 'torn')
  assert.equal(run.openId(), id)
})

test('a to-do added and done is recorded without its text; a dropped one is not marked done', (t) => {
  const { dataDir, read } = setUp(t)
  const add = (): string => {
    const r = addTodo(dataDir, { project: 'Demo', text: 'Secret words', mode: 'needs-me', source: 'user' })
    assert.ok('item' in r)
    return r.item.id
  }
  const first = add()
  markDone(dataDir, first)
  markDone(dataDir, first)
  dropTodo(dataDir, add())
  const events = read()
  assert.deepEqual(events.map((e) => e.kind), ['todo-added', 'todo-done', 'todo-added'])
  assert.equal(events[1].todo, first)
  assert.ok(!JSON.stringify(events).includes('Secret words'))
})

test('an idle stretch with runnable work is written once, when it ends', (t) => {
  const { dataDir, read } = setUp(t)
  const look = idleRunnableLog(eventsFile(dataDir))
  const joined = { lead: 'lead-demo', project: 'Demo', taskId: null }
  look(joined, true, () => true, 0)
  look(joined, true, () => null, 60_000)
  look(joined, true, () => true, 120_000)
  look(joined, false, () => true, 180_000)
  look(joined, false, () => true, 200_000)
  look(joined, true, () => true, 300_000)
  look(joined, true, () => false, 360_000)
  assert.deepEqual(read().map((e) => [e.kind, e.minutes, e.ended]), [['idle-runnable', 3, 'lead-active'], ['idle-runnable', 1, 'no-runnable-work']])
})
