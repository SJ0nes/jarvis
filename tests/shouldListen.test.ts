import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldListen } from '../src/main/discordGateway.ts'

const id = '123456789012345678'
test('shouldListen needs enabled, a token and a valid user id', () => {
  assert.equal(shouldListen({ enabled: true, userId: id }, true), true)
  assert.equal(shouldListen({ enabled: false, userId: id }, true), false)
  assert.equal(shouldListen({ enabled: true, userId: id }, false), false)
  assert.equal(shouldListen({ enabled: true }, true), false)
  assert.equal(shouldListen({ enabled: true, userId: 'abc' }, true), false)
  assert.equal(shouldListen(undefined, true), false)
})
