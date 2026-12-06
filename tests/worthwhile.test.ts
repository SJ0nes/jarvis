import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunTask } from '../src/main/run.ts'
import { refusedAdded } from '../src/main/worthwhile.ts'

const goal = 'Finish the  export for Account Holders'
const examples = ['faster tests', 'the setup guide']
const mine = (tokens = 1000): RunTask => ({ id: 'a', title: 'Plan', minutes: 30, tokens, after: [], approvedBy: 'user' })
const added = (over: Partial<RunTask> = {}): RunTask => ({ id: 'x', title: 'Extra', minutes: 5, tokens: 200, after: [], approvedBy: 'director', reason: 'it crashes', benefit: 'no crash', finishTest: 'a test passes', serves: 'account holders', kind: 'fault', ...over })
const check = (...tasks: RunTask[]): string | null => refusedAdded(goal, examples, tasks)

test('a worthwhile added task passes, whichever passing kind it is', () => {
  for (const kind of ['fault', 'gap', 'needed', 'improvement']) assert.equal(check(mine(), added({ kind })), null, kind)
  for (const serves of ['  Account\nHOLDERS ', 'the export', 'faster tests', 'setup guide']) assert.equal(check(mine(), added({ serves })), null, serves)
  assert.equal(check(mine()), null)
})

test('each missing field is named', () => {
  assert.match(check(mine(), added({ reason: ' ', benefit: undefined, finishTest: '', serves: undefined, kind: undefined }))!, /^task x: .*missing reason, benefit, finishTest, serves, kind\.$/)
  assert.match(check(mine(), added({ finishTest: undefined }))!, /missing finishTest\.$/)
})

test('failing and unknown kinds are refused with their own reason', () => {
  for (const [kind, why] of [['restyle', /restyling/], ['rereview', /re-reviewing reviewed work/], ['docs', /docs nobody asked for/], ['tidy', /kind must be one of/], ['toString', /kind must be one of/]] as const)
    assert.match(check(mine(), added({ kind }))!, why, kind)
})

test('serves must be whole words from the goal or one worthwhile example', () => {
  // Not there, part of a word, too short, and spread over two entries.
  for (const serves of ['new users', 'count holders', 'port', 'he', 'tests the setup', 'a.count']) assert.match(check(mine(), added({ serves }))!, /^task x: .*no named beneficiary in the directive/, serves)
})

test('filler words alone name no beneficiary, even when the goal holds them', () => {
  for (const serves of ['the', 'for', 'for the']) assert.match(refusedAdded('Finish it for the team', [], [mine(), added({ serves })])!, /no named beneficiary/, serves)
  assert.equal(refusedAdded('Finish it for the team', [], [mine(), added({ serves: 'for the team' })]), null)
})

test('added work is capped at 20% of the tasks the user agreed, summed', () => {
  assert.equal(check(mine(), added({ tokens: 200 })), null)
  assert.match(check(mine(), added({ tokens: 201 }))!, /^task x: .*201 tokens.*20% of the 1000 tokens/)
  assert.equal(check(added({ tokens: 100 }), added({ id: 'y', tokens: 100 }), mine()), null)
  assert.match(check(mine(), added(), added({ id: 'y', tokens: 1 }))!, /^task y: .*201 tokens.*1000 tokens/)
  assert.match(check(added({ tokens: 1 }))!, /1 tokens, over 20% of the 0 tokens/)
})
