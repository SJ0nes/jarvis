import { test } from 'node:test'
import assert from 'node:assert/strict'
import { afterAction, planLine } from '../src/renderer/src/planLine.ts'
import type { PlanView } from '../src/shared/planTypes.ts'

const base: PlanView = {
  held: false,
  by: null,
  hard: false,
  reason: null,
  resetTold: false,
  since: null,
  five: { pct: 40, soft: 88, hard: 95 },
  week: { pct: 20, soft: 90, hard: 97 },
  readingNote: null,
  shut: { safe: true, rows: [], summary: '', at: 0 },
  queuedHeld: 0
}

test('says nothing with no view, or when clear and far from the line', () => {
  assert.equal(planLine(null), '')
  assert.equal(planLine(base), '')
})

test('held shows the reason, the hard line and queued starts', () => {
  const unknown = { ...base, five: { pct: null, soft: 88, hard: 95 }, week: { pct: null, soft: 90, hard: 97 } }
  assert.equal(planLine({ ...unknown, held: true, by: 'user', reason: 'Paused by the user.' }), 'Paused by the user.')
  assert.equal(planLine({ ...unknown, held: true, reason: 'Paused by Jarvis: too much running.' }), 'Paused by Jarvis: too much running.')
  assert.equal(planLine({ ...unknown, held: true, by: 'user', reason: 'You paused everything.' }), 'Paused: You paused everything.')
  assert.equal(planLine({ ...unknown, held: true, reason: 'Reserve reached', hard: true, queuedHeld: 1 }), 'Paused: Reserve reached. Hard line reached. 1 queued start held.')
  assert.equal(planLine({ ...unknown, held: true, reason: 'x', queuedHeld: 3 }), 'Paused: x. 3 queued starts held.')
})

test('held shows the live reading, and that the limit has reset once it was seen', () => {
  const held = { ...base, held: true, reason: 'The 5-hour reading is at 88%.', five: { pct: 9, soft: 88, hard: 95 } }
  assert.equal(planLine(held), 'Paused: The 5-hour reading is at 88%. Plan use now: 5-hour 9%, weekly 20%.')
  assert.equal(planLine({ ...held, resetTold: true }), 'Paused: The 5-hour reading is at 88%. The limit has reset. Plan use now: 5-hour 9%, weekly 20%.')
})

test('held with a stale or missing reading shows the n/a note and no number', () => {
  const line = planLine({ ...base, held: true, reason: 'x', resetTold: true, readingNote: 'n/a: no plan reading for 90 min' })
  assert.equal(line, 'Paused: x. The limit has reset. n/a: no plan reading for 90 min')
})

test('not held shows the figures only within 5 of the soft line', () => {
  assert.equal(planLine({ ...base, five: { pct: 85, soft: 88, hard: 95 } }), '5-hour plan use 85%. At 88% Jarvis stops starting new work and winds the leads down, keeping the rest of your plan in reserve.')
  assert.equal(planLine({ ...base, five: { pct: 82, soft: 88, hard: 95 } }), '')
  assert.equal(planLine({ ...base, week: { pct: 87, soft: 90, hard: 97 } }), 'Weekly plan use 87%. At 90% Jarvis stops starting new work and winds the leads down, keeping the rest of your plan in reserve.')
})

test('a set line shows the reserve line and where winding down starts; near is judged on the latter', () => {
  const five = { pct: 80, soft: 84, hard: 90, line: 90 }
  assert.equal(planLine({ ...base, five }), '5-hour plan use 80%. At 84% Jarvis stops starting new work and winds the leads down; leads stop by 90%, keeping the rest of your plan in reserve.')
  assert.equal(planLine({ ...base, five: { ...five, pct: 78 } }), '')
  assert.equal(planLine({ ...base, week: { pct: 87, soft: 90, hard: 97, line: 90 } }), 'Weekly plan use 87%. At 90% Jarvis stops starting new work and winds the leads down, keeping the rest of your plan in reserve.')
})

test('afterAction drops what the plan line already says and keeps what adds something', () => {
  assert.equal(afterAction('Nothing is paused.'), '')
  assert.equal(afterAction('Paused. 0 queued starts are held and the leads are being told to wind down. Nothing starts until you resume.'), '')
  assert.equal(afterAction('Resumed. Queued starts now due: none.'), '')
  assert.equal(afterAction('Lifted. Queued starts now due: none.'), '')
  assert.equal(afterAction('Resumed. Queued starts now due: q1 (alpha), q2 (beta).'), 'Running again. Starting now: q1 (alpha), q2 (beta).')
  assert.equal(afterAction('Resumed. Queued starts released: q3 (alpha).'), 'Running again. Starting now: q3 (alpha).')
  assert.equal(afterAction('Resumed. Queued starts now due: none. New goals typed now: g1, g2.'), 'Running again. New goals typed now: g1, g2.')
})

test('afterAction warns when the hold will come back', () => {
  const warn = ' The weekly reading is still over the reserve line at 91%; the hold will come back on the next check.'
  const plan = { ...base, week: { pct: 91, soft: 90, hard: 97 } }
  assert.equal(afterAction(`Resumed. Queued starts now due: none.${warn}`, plan), 'Running again, but weekly use is at 91%, past the stop line of 90%, so Jarvis will pause again at its next check.')
  assert.equal(afterAction(`Resumed. Queued starts now due: none.${warn}`), 'Running again, but weekly use is at 91%, past its stop line, so Jarvis will pause again at its next check.')
  const set = 'Resumed. Queued starts now due: none. New goals still held: g1. The 5-hour reading is at 85%, still past 84%, where winding down starts so leads stop by the reserve line of 90%; the hold will come back on the next check.'
  assert.equal(afterAction(set), 'Running again, but 5-hour use is at 85%, past the stop line of 84%, so Jarvis will pause again at its next check. New goals still held: g1.')
})

test('afterAction passes unknown text through unchanged', () => {
  assert.equal(afterAction('That did not go through.'), 'That did not go through.')
})

test('an unreadable value shows only the note', () => {
  assert.equal(planLine({ ...base, five: { pct: null, soft: 88, hard: 95 }, readingNote: '5-hour reading n/a: no reading yet' }), '5-hour reading n/a: no reading yet')
})
