import { test } from 'node:test'
import assert from 'node:assert/strict'
import { closeRunTask, linkRunTask, runOutcomeOf } from '../src/main/runLink.ts'

const ok = { startable: () => null, heldBy: () => null }

test('no run task links nothing; a startable free one is trimmed and kept', () => {
  assert.deepEqual(linkRunTask(ok, 'Demo', undefined), {})
  assert.deepEqual(linkRunTask(ok, 'Demo', ' a '), { runTask: 'a' })
})

test('a task that cannot start, or is held by a running lead, is refused with the reason', () => {
  const bad = linkRunTask({ ...ok, startable: () => 'No run is open.' }, 'Demo', 'a')
  assert.ok('error' in bad && bad.error.includes('No run is open.'))
  const held = linkRunTask({ ...ok, heldBy: (p, t) => (p === 'Demo' && t === 'a' ? 'lead-demo' : null) }, 'Demo', 'a')
  assert.ok('error' in held && held.error.includes('lead-demo'))
})

test('only done and failed map to a run outcome', () => {
  assert.equal(runOutcomeOf('done'), 'done')
  assert.equal(runOutcomeOf('failed'), 'failed')
  for (const o of ['stopped', 'redirected', 'exited', 'interrupted']) assert.equal(runOutcomeOf(o), null)
})

test('closeRunTask marks and reports only for a linked task with a mapped outcome', () => {
  const calls: string[] = []
  const mark = (p: string, t: string, o: string): string => (calls.push(`${p}/${t}/${o}`), 'Recorded.')
  assert.equal(closeRunTask(mark, 'Demo', 'a', 'done'), ' Run task: Recorded.')
  assert.equal(closeRunTask(mark, 'Demo', 'b', 'failed'), ' Run task: Recorded.')
  assert.equal(closeRunTask(mark, 'Demo', undefined, 'done'), '')
  assert.equal(closeRunTask(mark, 'Demo', 'a', 'stopped'), '')
  assert.deepEqual(calls, ['Demo/a/done', 'Demo/b/failed'])
})
