import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fromLabel, modeText, replyFrom } from '../src/shared/voiceMode.ts'

test('Auto with both sessions running names both models', () => {
  assert.equal(modeText({ auto: true, front: 'sonnet', director: 'fable' }), 'Auto: front voice sonnet + Director fable')
})

test('Auto with a cold Director says it has not started', () => {
  assert.equal(modeText({ auto: true, front: 'sonnet', director: null }), 'Auto: front voice sonnet, Director not started yet')
})

test('Auto with only the Director running says the front voice is not running', () => {
  assert.equal(modeText({ auto: true, front: null, director: 'fable' }), 'Auto: Director fable only, front voice not running')
})

test('Director-only mode shows the running model, and n/a when it is empty', () => {
  assert.equal(modeText({ auto: false, front: null, director: 'opus' }), 'Director only (opus)')
  assert.equal(modeText({ auto: false, front: null, director: '' }), 'Director only (model n/a)')
})

test('nothing running gives no mode line', () => {
  assert.equal(modeText({ auto: true, front: null, director: null }), null)
  assert.equal(modeText({ auto: false, front: null, director: null }), null)
})

test('a reply is labelled by its session and model', () => {
  assert.deepEqual(replyFrom('front', 'sonnet'), { session: 'front voice', model: 'sonnet' })
  assert.deepEqual(replyFrom('director', 'fable'), { session: 'Director', model: 'fable' })
})

test('a reply with no known model leaves the model out', () => {
  assert.deepEqual(replyFrom('director'), { session: 'Director', model: undefined })
  assert.equal(fromLabel(replyFrom('director', '')), 'Director')
})

test('an announcement comes from no session and carries no model', () => {
  assert.deepEqual(replyFrom(null, 'sonnet'), { session: 'announcement' })
  assert.equal(fromLabel(replyFrom(null)), 'announcement')
})

test('labels read as session then model', () => {
  assert.equal(fromLabel({ session: 'front voice', model: 'sonnet' }), 'front voice · sonnet')
  assert.equal(fromLabel(undefined), '')
})
