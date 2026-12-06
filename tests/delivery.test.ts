import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliveryFor, asksSomething, grantsApproval, onlyUserMayApprove, approvesGuarded, type DeliveryItem } from '../src/main/delivery.ts'

const report = (over: Partial<DeliveryItem> = {}): DeliveryItem => ({ kind: 'report', from: 'lead-alpha', taskId: 't1', question: 'Done. Tests pass.', ...over })
const here = { id: 'lead-alpha', taskId: 't1' }

test('asksSomething: ends in a question, tolerating closing marks', () => {
  assert.equal(asksSomething('Shall I go on?'), true)
  assert.equal(asksSomething('Go on (ok?)'), true)
  assert.equal(asksSomething('Done. Want me to push?  '), true)
  assert.equal(asksSomething('Which one? Either works.'), false)
  assert.equal(asksSomething('Done.'), false)
})

test('plain approve of a report that asks, same lead and task: lead', () => {
  assert.equal(deliveryFor({ item: report({ question: 'Done. Should I push it?' }), decision: 'approve', lead: here }), 'lead')
})

test('plain approve of a report that does not ask: director', () => {
  assert.equal(deliveryFor({ item: report(), decision: 'approve', lead: here }), 'director')
  assert.equal(deliveryFor({ item: report(), decision: 'ok', comment: '  ', lead: here }), 'director')
})

test('plain approve of a question-report whose lead has moved on or is gone: director', () => {
  const item = report({ question: 'Push it?' })
  assert.equal(deliveryFor({ item, decision: 'approve', lead: { id: 'lead-alpha', taskId: 't2' } }), 'director')
  assert.equal(deliveryFor({ item, decision: 'approve', lead: null }), 'director')
  assert.equal(deliveryFor({ item, decision: 'approve' }), 'director')
})

test('reject, approve with a comment, answer, default: lead only for the same lead on the same task', () => {
  assert.equal(deliveryFor({ item: report(), decision: 'reject', lead: here }), 'lead')
  assert.equal(deliveryFor({ item: report(), decision: 'approve', comment: 'also add x', lead: here }), 'lead')
  const q: DeliveryItem = { kind: 'question', from: 'lead-alpha', taskId: 't1', question: 'Which?' }
  assert.equal(deliveryFor({ item: q, decision: 'answer', comment: 'A', lead: here }), 'lead')
  assert.equal(deliveryFor({ item: { ...q, kind: 'default' }, decision: 'answer', comment: 'B', lead: here }), 'lead')
  assert.equal(deliveryFor({ item: q, decision: 'default', lead: here }), 'lead')
  for (const decision of ['reject', 'answer', 'default'] as const) {
    assert.equal(deliveryFor({ item: q, decision, comment: 'x', lead: { id: 'lead-alpha', taskId: 't2' } }), 'director')
    assert.equal(deliveryFor({ item: q, decision, comment: 'x', lead: { id: 'lead-beta', taskId: 't1' } }), 'director')
    assert.equal(deliveryFor({ item: q, decision, comment: 'x', lead: null }), 'director')
  }
})

test('items from the Director, Jarvis or other sources never go to a lead', () => {
  for (const from of ['Director', 'director', 'front', 'brief', 'brief-missed', 'brief-rules', 'posts']) {
    const item = report({ from })
    assert.equal(deliveryFor({ item, decision: 'reject', lead: here }), 'director')
  }
})

test('an item with no taskId never goes to a lead', () => {
  const item = report({ taskId: undefined })
  assert.equal(deliveryFor({ item, decision: 'reject', lead: { id: 'lead-alpha' } }), 'director')
  assert.equal(deliveryFor({ item, decision: 'reject', lead: here }), 'director')
})

test('grantsApproval: a bare yes grants, a conditional one does not', () => {
  for (const t of ['y', 'Yes', 'yeah', 'ok', 'Okay.', 'sure!', 'approve', 'Approved', 'approve once', 'do it', 'push it', 'go ahead', 'Yes. Do what you recommend', 'yes.']) assert.equal(grantsApproval(t), true, t)
  for (const t of ["yes but don't push it", 'ok, wait', 'go away', 'no', 'Your call: do what you recommend.', 'yesterday', '']) assert.equal(grantsApproval(t), false, t)
})

test('only the user approves a guarded action; the Director may only refuse one', () => {
  const key = { approvalKey: '0123456789abcdef' }
  for (const q of [key, { approvalKeys: ['0123456789abcdef'] }, { grant: {} }, { push: { project: 'p', folder: 'f', branch: 'main', sha: 'abc' } }]) {
    assert.equal(onlyUserMayApprove(q, false, 'approve'), true)
    assert.equal(onlyUserMayApprove(q, false, 'answer'), true)
    assert.equal(onlyUserMayApprove(q, false, 'reject'), false)
    assert.equal(onlyUserMayApprove(q, true, 'approve'), false)
    assert.equal(approvesGuarded(q, 'Yes', true), true)
    assert.equal(approvesGuarded(q, 'Yes', false), false)
    assert.equal(approvesGuarded(q, 'Yes, but later', true), false)
  }
  assert.equal(onlyUserMayApprove({}, false, 'approve'), false)
  assert.equal(approvesGuarded({ approvalKeys: [] }, 'Yes', true), false)
})
