import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalLog, goalLog, helperLog, incidentLines, incidentLog, reviewState, type StateFacts } from '../src/main/leadEvents.ts'

const base: StateFacts = {
  exited: false, inTurn: false, guard: false, openQuestion: false, needs: false, helpers: false, starting: false, compacting: false, hasTask: true, paused: false, goalPending: false
}
const of = (f: Partial<StateFacts>): string => {
  const s = reviewState({ ...base, ...f })
  return s.why ? `${s.state}: ${s.why}` : s.state
}

test('a lead state from its facts', () => {
  assert.equal(of({ exited: true, inTurn: true }), 'exited')
  assert.equal(of({ inTurn: true, guard: true, openQuestion: true }), 'working')
  assert.equal(of({ guard: true, needs: true }), 'waiting-guard')
  assert.equal(of({ openQuestion: true, helpers: true }), 'waiting-user')
  assert.equal(of({ needs: true }), 'waiting-user')
  assert.equal(of({ helpers: true }), 'waiting-helper')
  assert.equal(of({ starting: true }), 'idle: starting')
  assert.equal(of({ compacting: true }), 'idle: waiting for compaction')
  assert.equal(of({ hasTask: false, paused: true }), 'idle: finished')
  assert.equal(of({ paused: true }), 'idle: paused (over budget)')
  assert.equal(of({ goalPending: true }), 'idle: goal not picked up')
  assert.equal(of({}), 'idle: task open')
})

const temp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-leadev-'))
const read = (file: string): Record<string, unknown>[] => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
/** The events without their time stamps. */
const bare = (file: string): Record<string, unknown>[] => read(file).map(({ at: _at, ...rest }) => rest)
const joined = { lead: 'lead-x', project: 'X', taskId: 't1' }

test('a goal is given up at most once, and a sent one is not lost with its lead', () => {
  const file = join(temp(), 'events.jsonl')
  const lost = goalLog(file, joined, 'retask')
  lost.drop('lead exited')
  lost.gaveUp('send failed')
  lost.sent()
  const taken = goalLog(file, joined, 'start')
  taken.sent()
  taken.sent()
  taken.drop('lead exited')
  taken.gaveUp('not picked up')
  taken.gaveUp('not picked up')
  const lines = read(file) as { kind: string; via: string; why?: string; taskId: string }[]
  assert.deepEqual(lines.map((l) => [l.kind, l.via, l.why ?? '']), [
    ['goal-queued', 'retask', ''],
    ['goal-gave-up', 'retask', 'lead exited'],
    ['goal-queued', 'start', ''],
    ['goal-sent', 'start', ''],
    ['goal-gave-up', 'start', 'not picked up']
  ])
  assert.ok(lines.every((l) => l.taskId === 't1'))
})

test('a helper starts once and ends once: done, quiet, or with its lead', () => {
  const file = join(temp(), 'events.jsonl')
  const log = helperLog(file)
  const startedAt = '2026-01-01T10:00:00.000Z'
  const now = Date.parse(startedAt)
  const h = (id: string, status: 'working' | 'done' | 'quiet', at: string | null = startedAt, silentMin = 0) => ({ id, model: 'sonnet', status, startedAt: at, changedAt: now - silentMin * 60_000, task: 'secret task text' })
  log.look(joined, [h('a', 'working'), h('b', 'working'), h('c', 'working'), h('later', 'working', null)], now)
  // Quiet for a few minutes is often a long command: nothing is written yet.
  log.look({ ...joined, taskId: 't2' }, [h('a', 'done'), h('b', 'quiet', startedAt, 19), h('c', 'working')], now)
  assert.equal(bare(file).filter((l) => l.kind === 'helper-end').length, 1)
  log.look(joined, [h('b', 'quiet', startedAt, 20)], now)
  log.look(joined, [h('b', 'quiet', startedAt, 25)], now)
  // It writes again, then finishes: it still gets its done.
  log.look(joined, [h('b', 'working')], now)
  log.look(joined, [h('a', 'done'), h('b', 'done'), h('c', 'working')], now)
  assert.equal(log.open(joined.lead), true)
  log.over(joined.lead)
  log.over(joined.lead)
  assert.equal(log.open(joined.lead), false)
  const due = '2026-01-01T11:00:00.000Z'
  assert.deepEqual(bare(file), [
    { ...joined, kind: 'helper-start', helper: 'a', model: 'sonnet', due },
    { ...joined, kind: 'helper-start', helper: 'b', model: 'sonnet', due },
    { ...joined, kind: 'helper-start', helper: 'c', model: 'sonnet', due },
    { ...joined, kind: 'helper-end', helper: 'a', why: 'done' },
    { ...joined, kind: 'helper-end', helper: 'b', why: 'quiet' },
    { ...joined, kind: 'helper-end', helper: 'b', why: 'done' },
    { ...joined, kind: 'helper-end', helper: 'c', why: 'lead-ended' }
  ])
  assert.ok(!readFileSync(file, 'utf8').includes('secret'))
})

test('an approved key is used when it leaves the file, and otherwise unusable once its lead is over', () => {
  const dir = temp()
  const file = join(dir, 'events.jsonl')
  const approvals = join(dir, 'approvals.json')
  const log = approvalLog(file, approvals)
  log.asked('q1', joined, ['k1', 'k2'])
  log.decided('q1', joined, ['k1', 'k2'], true)
  writeFileSync(approvals, JSON.stringify(['k1', 'k2']))
  log.written('q1', joined, ['k1', 'k2'])
  log.check()
  writeFileSync(approvals, 'half writ')
  log.check()
  writeFileSync(approvals, JSON.stringify(['k2']))
  log.check()
  log.check()
  log.over('another-lead', 'lead exited')
  log.over(joined.lead, 'lead stopped')
  log.over(joined.lead, 'lead exited')
  writeFileSync(approvals, '[]')
  log.check()
  assert.deepEqual(bare(file), [
    { ...joined, kind: 'approval-asked', item: 'q1', keys: ['k1', 'k2'] },
    { ...joined, kind: 'approval-decided', item: 'q1', keys: ['k1', 'k2'], yes: true },
    { ...joined, kind: 'approval-used', item: 'q1', key: 'k1' },
    { ...joined, kind: 'approval-unusable', item: 'q1', keys: ['k2'], why: 'not used: lead stopped' },
    // Still watched: the guard would take it, and did.
    { ...joined, kind: 'approval-used', item: 'q1', key: 'k2' }
  ])
})

test('a key used just before its lead ends is reported used, not unusable', () => {
  const dir = temp()
  const file = join(dir, 'events.jsonl')
  const approvals = join(dir, 'approvals.json')
  const log = approvalLog(file, approvals)
  log.written('q1', joined, ['k1'])
  writeFileSync(approvals, '[]')
  log.over(joined.lead, 'lead exited')
  assert.deepEqual(bare(file), [{ ...joined, kind: 'approval-used', item: 'q1', key: 'k1' }])
})

test('a key in the file twice is reported used each time a copy goes', () => {
  const dir = temp()
  const file = join(dir, 'events.jsonl')
  const approvals = join(dir, 'approvals.json')
  const log = approvalLog(file, approvals)
  writeFileSync(approvals, JSON.stringify(['k1', 'k1']))
  log.written('q1', joined, ['k1'])
  log.check()
  writeFileSync(approvals, JSON.stringify(['k1']))
  log.check()
  log.check()
  writeFileSync(approvals, '[]')
  log.check()
  const used = { ...joined, kind: 'approval-used', item: 'q1', key: 'k1' }
  assert.deepEqual(bare(file), [used, used])
})

test('a key written for a lead that cannot use it is reported once and still watched', () => {
  const dir = temp()
  const file = join(dir, 'events.jsonl')
  const approvals = join(dir, 'approvals.json')
  const log = approvalLog(file, approvals)
  writeFileSync(approvals, JSON.stringify(['k1']))
  log.written('q1', joined, ['k1'], 'lead not running')
  log.over(joined.lead, 'lead exited')
  writeFileSync(approvals, '[]')
  log.check()
  assert.deepEqual(bare(file), [
    { ...joined, kind: 'approval-unusable', item: 'q1', keys: ['k1'], why: 'not used: lead not running' },
    { ...joined, kind: 'approval-used', item: 'q1', key: 'k1' }
  ])
})

test('the Incident section of a progress note: its lines, not "none" and nothing outside it', () => {
  const note = '# Progress\n## Done\n- not this\n## Incident\n\n- Deleted the wrong folder.\n* none\nNothing.\n2. The build is broken\u0007 now\n'.concat(`- ${'x'.repeat(400)}\n## Next\n- nor this\n`)
  assert.deepEqual(incidentLines(note), ['Deleted the wrong folder.', 'The build is broken now', 'x'.repeat(300)])
  assert.deepEqual(incidentLines('## Done\n- fine\n'), [])
})

test('a lead incident is recorded only once per project, across restarts', () => {
  const file = join(temp(), 'events.jsonl')
  const record = incidentLog(file)
  record(joined, '## Done\n- all good\n')
  record(joined, '## Incident\n- none\n')
  assert.throws(() => readFileSync(file), 'incident only if recorded')
  record(joined, '## Incident\n- Broke the build\n- Broke the build\n')
  // As after a restart: what was recorded is read back from the file.
  const later = { lead: 'lead-y', project: 'X', taskId: null }
  incidentLog(file)(later, '## Incident\n- Broke the build\n- Lost a file\n')
  assert.deepEqual(bare(file), [
    { ...joined, kind: 'incident', by: 'lead', text: 'Broke the build' },
    { ...later, kind: 'incident', by: 'lead', text: 'Lost a file' }
  ])
})
