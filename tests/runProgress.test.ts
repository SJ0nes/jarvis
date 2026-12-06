import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveRun, type RunTask } from '../src/main/run.ts'
import { createRunProgress, runLogFile } from '../src/main/runProgress.ts'

const task = (id: string, extra: Partial<RunTask> = {}): RunTask => ({ id, title: `Task ${id}`, minutes: 30, tokens: 10_000, after: [], approvedBy: 'user', ...extra })

function setUp() {
  const dataDir = mkdtempSync(join(tmpdir(), 'jarvis-runprogress-'))
  const added = task('c', { approvedBy: 'director', tokens: 1000, reason: 'the log is noisy', benefit: 'quieter', finishTest: 'no warnings', serves: 'ship', kind: 'fault' })
  const saved = saveRun(dataDir, [{ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [task('a'), task('b'), added] }])
  assert.ok(!('refused' in saved))
  const said: string[] = []
  const reports: string[] = []
  let clock = Date.parse('2026-01-05T09:00:00Z')
  const make = () =>
    createRunProgress({
      dataDir,
      now: () => (clock += 60_000),
      say: (l) => void said.push(l),
      fileReport: (t) => void reports.push(t),
      records: () => [{ kind: 'task-end', at: '2026-01-05T09:30:00Z', project: 'Demo', lead: 'lead-demo', goal: 'Do a', outcome: 'done', estimate: { minutes: 30, tokens: 10_000 }, used: { minutes: 20, tokens: 8000 } }],
      timeZone: () => 'UTC'
    })
  return { dataDir, said, reports, make }
}

test('an open run refuses turning the weekly pace hold off; with none open it saves; on is always allowed', () => {
  const { dataDir, make } = setUp()
  const run = make()
  const project = { project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [] }
  assert.equal(run.refusePaceOff(false), null)
  assert.equal(run.refusePaceOff(true), null)
  assert.equal(run.refusePaceOff(undefined), null)
  const off = saveRun(dataDir, [project], undefined, false)
  assert.ok(!('refused' in off) && off.weeklyPace === false)
  run.start()
  // Already off before the run opened: nothing is lifted.
  assert.equal(run.refusePaceOff(false), null)
  saveRun(dataDir, [project], undefined, true)
  assert.match(run.refusePaceOff(false)!, /^Not saved: a run is open, so its weekly pace hold cannot be turned off until it ends\.$/)
  assert.equal(run.refusePaceOff(true), null)
  assert.equal(run.refusePaceOff(undefined), null)
  run.end('done')
  assert.equal(run.refusePaceOff(false), null)
})

test('each milestone pings once, a restart reads the same log, and one report is filed', () => {
  const { said, reports, make } = setUp()
  const run = make()
  assert.match(run.taskDone('Demo', 'a', 'done'), /No run is open/)
  assert.match(run.start(), /open: Demo/)
  assert.match(run.start(), /already open/)
  assert.match(run.taskDone('Other', 'a', 'done'), /not in the run/)
  assert.match(run.taskDone('Demo', 'z', 'done'), /no task z/)
  run.taskDone('Demo', 'a', 'done')
  assert.match(run.taskDone('Demo', 'a', 'done'), /already marked done/)
  run.taskDone('Demo', 'b', 'failed')
  assert.match(run.taskDone('Demo', 'b', 'failed'), /already marked failed/)

  const again = make()
  again.taskDone('Demo', 'b', 'done')
  assert.equal(said.filter((l) => l.includes('finished')).length, 0)
  assert.match(again.taskDone('Demo', 'c', 'done'), /call run_end/)
  assert.deepEqual(said.filter((l) => l.includes('finished')), ['Run: Demo finished, 3 tasks done.'])
  again.park({ project: 'Demo', action: 'push to main', reason: 'needs a yes', command: 'git push  origin main', next: 'went on to the docs' })
  assert.equal(said.length, 6)
  assert.ok(said.every((l) => l.startsWith('Run: ') && !l.includes('\n')))

  assert.match(again.end('the user is back'), /report is in the inbox/)
  assert.equal(said.at(-1), 'Run: ended. 3 done, 0 not done, 1 parked. The report is in the inbox.')
  assert.match(again.end('twice'), /No run is open/)
  assert.match(make().park({ project: 'Demo', action: 'x', reason: 'y', command: 'z', next: 'w' }), /No run is open/)
  assert.equal(said.length, 7)
  assert.equal(reports.length, 1)
  for (const part of ['started 09:01', 'Why it ended: the user is back', 'c: Task c [added by the Director; reason: the log is noisy; finish test: no warnings]', 'n/a (usage is not tracked per run task)', 'Failed: none', 'Demo: push to main', 'Reason: needs a yes', '    git push  origin main', 'The lead did next: went on to the docs', '20 of 30 min, 8k of 10k tokens']) assert.ok(reports[0].includes(part), part)
})

test('a project is included only while a run with it is open', () => {
  const { dataDir, make } = setUp()
  const run = make()
  assert.equal(run.includes('Demo'), false)
  run.start()
  assert.equal(run.includes(' demo '), true)
  assert.equal(run.includes('Other'), false)
  writeFileSync(runLogFile(dataDir), '{')
  assert.equal(run.includes('Demo'), false)
})

test('startable says why a run task cannot start, and null when it can', () => {
  const { dataDir, make } = setUp()
  const run = make()
  assert.match(run.startable('Demo', 'a') ?? '', /No run is open/)
  run.start()
  assert.equal(run.startable(' demo ', 'a'), null)
  assert.match(run.startable('Other', 'a') ?? '', /not in the run/)
  assert.match(run.startable('Demo', 'z') ?? '', /no task z/)
  run.taskDone('Demo', 'a', 'done')
  assert.match(run.startable('Demo', 'a') ?? '', /already marked done/)
  run.taskDone('Demo', 'b', 'failed')
  assert.equal(run.startable('Demo', 'b'), null) // a failed task may be retried
  const plan = [task('x', { needs: 'a login' }), task('y', { after: ['x'] }), task('z', { after: ['a'] })]
  saveRun(dataDir, [{ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [task('a'), ...plan] }])
  assert.match(run.startable('Demo', 'x') ?? '', /needs something from the user/)
  assert.match(run.startable('Demo', 'y') ?? '', /after x/)
  assert.equal(run.startable('Demo', 'z'), null)
  writeFileSync(runLogFile(dataDir), '{')
  assert.match(run.startable('Demo', 'z') ?? '', /RUNLOG-INVALID/)
})

test('a missing agreement or a broken log is refused with a reason', () => {
  const { dataDir, said, make } = setUp()
  const bare = createRunProgress({ dataDir: join(dataDir, 'empty'), now: () => 0, say: () => {}, fileReport: () => {}, records: () => [] })
  assert.match(bare.start(), /No run agreement/)
  for (const bad of ['{', '{"version":1}', 'null']) {
    writeFileSync(runLogFile(dataDir), bad)
    const run = make()
    for (const reply of [run.start(), run.taskDone('Demo', 'a', 'done'), run.end('x')]) assert.match(reply, /RUNLOG-INVALID/)
  }
  assert.equal(said.length, 0)
})

test('a project is told finished once, dropped tasks stay in the report, and a failed report leaves the run open', () => {
  const { dataDir, said, reports, make } = setUp()
  const plan = (ids: string[]): void => void saveRun(dataDir, [{ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: ids.map((id) => task(id)) }])
  plan(['a'])
  make().start()
  make().taskDone('Demo', 'a', 'done')
  plan(['a', 'b'])
  make().taskDone('Demo', 'b', 'done')
  assert.equal(said.filter((l) => l.includes('finished')).length, 1)
  plan(['b'])
  const broken = createRunProgress({ dataDir, now: () => 0, say: () => {}, fileReport: () => {}, records: () => { throw new Error('unreadable') } })
  assert.throws(() => broken.end('x'))
  assert.match(make().end('back'), /report is in the inbox/)
  assert.ok(reports[0].includes('Marked, no longer in the plan: Demo a done'))
})
