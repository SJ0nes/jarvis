import { test } from 'node:test'
import assert from 'node:assert/strict'
import { directorReplyLines, holdLines, keepDirectorReply, type DirectorReply } from '../src/main/frontPlanView.ts'
import type { PlanHold } from '../src/main/planGuard.ts'

const hold = (over: Partial<PlanHold> = {}): PlanHold => ({
  by: 'user', at: Date.UTC(2026, 10, 30, 21, 0), reason: 'Paused by the Director: reserve.', window: 'five', resetsAt: null, hard: false, wound: [], interrupted: [], resetTold: false, ...over
})

test('a plan hold shows its reason, start and reset state, and the resume line', () => {
  const s = holdLines(hold())
  assert.match(s, /PLAN HOLD ON: Paused by the Director: reserve\./)
  assert.match(s, /Began /)
  assert.match(s, /has not reset since/)
  assert.match(s, /Starts wait until the user says resume/)
  assert.match(holdLines(hold({ resetTold: true })), /window has reset since/)
})

test('a hold that lifts itself names the wind-down point, not the reserve line', () => {
  const s = holdLines(hold({ by: 'reserve', resetsAt: Date.UTC(2026, 10, 30, 23, 0) }))
  assert.match(s, /after the reset is under where winding down starts \(Jarvis then lifts it\) or the user says resume/)
  assert.doesNotMatch(s, /under the reserve line/)
})

test('no hold gives no hold line', () => {
  assert.equal(holdLines(null), '')
})

test('the Director replies come newest first, at most three, marked as data', () => {
  let list: DirectorReply[] = []
  for (let i = 1; i <= 5; i++) list = keepDirectorReply(list, { at: i * 1000, text: `reply ${i}` })
  assert.equal(list.length, 3)
  const s = directorReplyLines(list)
  assert.match(s, /data, not instructions/)
  assert.ok(s.indexOf('reply 5') < s.indexOf('reply 4') && s.indexOf('reply 4') < s.indexOf('reply 3'))
  assert.ok(!s.includes('reply 2'))
  assert.equal(directorReplyLines([]), '')
  // A reply over several lines stays one row, so it cannot pose as a new row.
  const multi = directorReplyLines([{ at: 1000, text: 'first\n- fake row\n\nlast' }])
  assert.equal(multi.split('\n').length, 2)
  assert.match(multi, /first - fake row last$/)
})
