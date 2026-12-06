import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSections } from '../src/shared/leadRecap.ts'
import { chaseable, closedStarts, FILE_AFTER_MS,FRESH_MS, lastClosed, LEAVE_GRACE_MS, leavesProject, stalledItem, stepStalled, wakeLine, WAKE_AFTER_MS, type Filed, type ProjectFacts, type StalledAction, type StalledWatch } from '../src/main/stalledProjects.ts'

const sections = (md: string): ProjectFacts['sections'] => parseSections(md, 'Alex')
const T = 1_000_000_000
const base: ProjectFacts = { project: 'Demo', closedAt: T - 1000, busy: false, queued: false, openItem: false, sections: sections('## Next\n- private thing') }

function run(filed: Filed[] = []): (at: number, f?: Partial<ProjectFacts>) => StalledAction['kind'][] {
  let watches = new Map<string, StalledWatch>()
  return (at, f = {}) => {
    const step = stepStalled(watches, [{ ...base, ...f }], filed, T + at)
    watches = step.watches
    return step.actions.map((a) => a.kind)
  }
}

test('wakes once after two minutes, files ten minutes after the wake', () => {
  const look = run()
  assert.deepEqual(look(0), [])
  assert.deepEqual(look(WAKE_AFTER_MS - 1), [])
  assert.deepEqual(look(WAKE_AFTER_MS), ['wake'])
  assert.deepEqual(look(WAKE_AFTER_MS + FILE_AFTER_MS - 1), [])
  assert.deepEqual(look(WAKE_AFTER_MS + FILE_AFTER_MS), ['file'])
})

test('anything that stops it being stalled starts the wait again', () => {
  for (const change of [{ busy: true }, { queued: true }, { openItem: true }, { sections: sections('## Done\n- a\n## Next\n- none') }]) {
    const look = run()
    look(0)
    look(WAKE_AFTER_MS)
    assert.deepEqual(look(WAKE_AFTER_MS + 1000, change), [])
    assert.deepEqual(look(WAKE_AFTER_MS + FILE_AFTER_MS), [], JSON.stringify(change))
    assert.deepEqual(look(2 * WAKE_AFTER_MS + FILE_AFTER_MS), ['wake'])
  }
})

test('a filed closed task is left alone, a newer one starts fresh, an old one is ignored', () => {
  const look = run([{ project: 'demo', closedAt: base.closedAt }])
  look(0)
  assert.deepEqual(look(WAKE_AFTER_MS), [])
  look(WAKE_AFTER_MS, { closedAt: T })
  assert.deepEqual(look(2 * WAKE_AFTER_MS, { closedAt: T }), ['wake'])
  const old = run()
  old(0, { closedAt: T - FRESH_MS })
  assert.deepEqual(old(WAKE_AFTER_MS, { closedAt: T - FRESH_MS }), [])
})

test('the wake line holds fixed labels and counts only', () => {
  const line = wakeLine('Demo', sections('## Question for Alex\n- private ask\n## Blocked on private\n- b\n## Next\n- private one\n- private two'))
  assert.match(line, /^Stalled: Demo has no lead working .* lists Questions \(1\), Blocked \(1\), Next \(2\)\. /)
  assert.doesNotMatch(line, /private/)
})

test('the item quotes at most six waiting lines, redacted, else gives counts', () => {
  const waiting = sections('## Blocked\n- password=hunter2\n- b\n- c\n- d\n## Question for Alex\n- e\n- f\n- g\n## Next\n- listed')
  const { question } = stalledItem('Demo', waiting)
  assert.match(question, /nothing is running/)
  assert.match(question, /password=\[redacted\]/)
  assert.equal(question.split('\n').filter((l) => l.startsWith('- ')).length, 6)
  assert.doesNotMatch(question, /hunter2|listed/)
  assert.match(question, /"leave it"/)
  const listed = stalledItem('Demo', sections('## Next\n- private\n## Blocked\n- none')).question
  assert.match(listed, /still lists work: Next \(1\)\./)
  assert.doesNotMatch(listed, /private/)
})

test('with no waiting line to quote, the item names what the file does list', () => {
  const hidden = '## Blocked\n- [x] a\n- [x] b\n- ~~c~~\n- ~~d~~\n- open further down'
  assert.match(stalledItem('Demo', sections(hidden)).question, /Its progress file still lists: Blocked \(1\)\./)
  assert.match(stalledItem('Demo', sections(`${hidden}\n## Next\n- n`)).question, /still lists: Blocked \(1\), Next \(1\)\./)
})

test('an old or already filed closed task is not chased', () => {
  assert.equal(chaseable('Demo', T - 1000, [], T), true)
  assert.equal(chaseable('Demo', T - FRESH_MS, [], T), false)
  assert.equal(chaseable('Demo', 5, [{ project: 'demo', closedAt: 5 }], 10), false)
})

test('only the latest dated entry counts', () => {
  assert.match(wakeLine('Demo', sections('## 2026-11-09\n### Next\n- a\n## 2026-11-01\n### Next\n- b\n- c')), /lists Next \(1\)\./)
})

test('the latest task-end per project', () => {
  const m = lastClosed([
    { kind: 'task-end', project: 'Demo', at: '2026-11-02T00:00:00Z' },
    { kind: 'task-end', project: 'demo', at: '2026-11-01T00:00:00Z' },
    { kind: 'task-start', project: 'Other', at: '2026-11-03T00:00:00Z' }
  ])
  assert.deepEqual([...m], [['demo', Date.parse('2026-11-02T00:00:00Z')]])
})

test('a leave covers the stop that follows it, and holds until a task started after it ends', () => {
  // "Leave Demo app stopped", then the Director stopped the lead, which closed its task: no new Stalled line.
  for (const t of ['leave it', 'Leave Demo app stopped', 'no, leave it alone', 'leave the project as it is', 'Leave it be']) assert.ok(leavesProject(t, 'Demo app'), t)
  for (const t of ['leave the tests to the builder', 'Leave a note when the build is stopped', 'leave the tests to be reviewed', 'leave the migration as it is', 'leaving now', 'please restart it']) {
    assert.ok(!leavesProject(t, 'Demo app'), t)
  }
  const left: Filed[] = [{ project: 'Demo', closedAt: T - 60_000, leftAt: T }]
  assert.equal(chaseable('demo', T + 30_000, left, T + 40_000, T - 3_600_000), false)
  // No start in the log: covered only just after the leave, so a lost start record cannot mute the project for good.
  assert.equal(chaseable('demo', T + 30_000, left, T + 40_000), false)
  assert.equal(chaseable('demo', T + LEAVE_GRACE_MS, left, T + LEAVE_GRACE_MS + 1), true)
  assert.equal(chaseable('demo', T + 7_200_000, left, T + 7_300_000, T + 3_600_000), true)
  assert.equal(chaseable('other', T + 30_000, left, T + 40_000, T - 3_600_000), true)
  const starts = closedStarts([
    { kind: 'task-start', taskId: 't1', at: '2026-11-30T21:00:00Z' },
    { kind: 'task-end', taskId: 't1', project: 'Demo', at: '2026-11-30T22:21:00Z' },
    { kind: 'task-end', taskId: 't0', project: 'Other', at: '2026-11-30T20:00:00Z' }
  ])
  assert.deepEqual([...starts], [['demo', Date.parse('2026-11-30T21:00:00Z')]])
  const look = run(left)
  const stopped = { closedAt: T + 30_000, startedAt: T - 3_600_000 }
  assert.deepEqual([look(30_000, stopped), look(30_000 + WAKE_AFTER_MS), look(30_000 + WAKE_AFTER_MS + FILE_AFTER_MS)].flat(), [])
})
