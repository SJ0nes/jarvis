import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isLocal, splitShow } from '../src/renderer/src/show.ts'

test('Show lines are displayed, not said', () => {
  assert.deepEqual(splitShow('Here is the new screen.\nShow: http://localhost:5173/\nTell me what to change.'), {
    said: 'Here is the new screen.\nTell me what to change.',
    shows: ['http://localhost:5173/']
  })
  assert.deepEqual(splitShow('No visuals here.'), { said: 'No visuals here.', shows: [] })
  assert.deepEqual(splitShow('Show: javascript:alert(1)').shows, [])
})

test('only previews on this computer are embedded', () => {
  assert.equal(isLocal('http://localhost:5173'), true)
  assert.equal(isLocal('http://127.0.0.1:3000/app'), true)
  assert.equal(isLocal('https://example.com'), false)
  assert.equal(isLocal('http://localhost.evil.com/'), false)
})
