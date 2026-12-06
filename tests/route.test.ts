import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PENDING_QUESTION_MS, routeDesk, type RouteInput } from '../src/shared/route.ts'

const base: RouteInput = { auto: true, frontRunning: true, directorRunning: true, pending: null, now: 1_000_000, windowMs: PENDING_QUESTION_MS }
const fresh = (id: 'front' | 'director') => ({ id, at: base.now - 1000 })

test('default route: auto with the front voice running goes to the front voice', () => {
  assert.equal(routeDesk(base), 'front')
})
test('default route: not auto goes to the Director', () => {
  assert.equal(routeDesk({ ...base, auto: false }), 'director')
})
test('default route: auto without the front voice goes to the Director', () => {
  assert.equal(routeDesk({ ...base, frontRunning: false }), 'director')
})
test('a fresh Director question routes to the Director even in auto with both running', () => {
  assert.equal(routeDesk({ ...base, pending: fresh('director') }), 'director')
})
test('a fresh front question routes to the front voice', () => {
  assert.equal(routeDesk({ ...base, auto: false, pending: fresh('front') }), 'front')
})
test('an expired question falls back to the default route', () => {
  assert.equal(routeDesk({ ...base, pending: { id: 'director', at: base.now - PENDING_QUESTION_MS } }), 'front')
})
test('a question from a session that is no longer running falls back to the default route', () => {
  assert.equal(routeDesk({ ...base, directorRunning: false, pending: fresh('director') }), 'front')
})
test('a forced hand-up beats a pending front question', () => {
  assert.equal(routeDesk({ ...base, forced: 'director', pending: fresh('front') }), 'director')
})
test('not auto with a pending front question and no front voice goes to the Director', () => {
  assert.equal(routeDesk({ ...base, auto: false, frontRunning: false, pending: fresh('front') }), 'director')
})
