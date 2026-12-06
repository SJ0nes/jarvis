import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearNote, goalAfterClear, retaskStep } from '../src/main/clearBetween.ts'
import { compactCommand } from '../src/main/retaskWait.ts'

test('in an open run the step is /clear', () => {
  assert.deepEqual(retaskStep(true, 'next goal'), { mode: 'clear', command: '/clear', doing: 'clearing its context', did: 'cleared its context' })
})

test('outside a run the step is the /compact line', () => {
  assert.deepEqual(retaskStep(false, 'next goal'), { mode: 'compact', command: compactCommand('next goal'), doing: 'compacting', did: 'compacted' })
})

test('clearNote joins the three notes and drops empty ones', () => {
  assert.equal(clearNote('wt.\n\n', '\n\nmap', ' browser'), 'wt.\n\n\n\nmap browser')
  assert.equal(clearNote('', '', ''), '')
})

test('goalAfterClear adds the note, or leaves the message alone without one', () => {
  assert.equal(goalAfterClear('goal', undefined), 'goal')
  assert.equal(goalAfterClear('goal', ''), 'goal')
  const out = goalAfterClear('goal', 'in worktree x')
  assert.ok(out.startsWith('goal') && out.endsWith('in worktree x'))
})
