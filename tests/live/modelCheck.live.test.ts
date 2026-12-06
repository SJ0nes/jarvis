// Run by hand, not part of `npm test` (its glob is tests/*.test.ts): this starts the real `claude` CLI and sends
// two tiny messages on the user's own plan, to prove the flags and the answer's shape that the fake runner assumes.
//   node --test --test-force-exit tests/live/modelCheck.live.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkModels } from '../../src/main/modelCheck.ts'

test('a model on every plan passes the real check', { timeout: 120_000 }, async () => {
  assert.deepEqual(await checkModels(['sonnet']), { refused: [], unchecked: [] })
})

test('an unknown model is refused with a clear message', { timeout: 120_000 }, async (t) => {
  const { refused, unchecked } = await checkModels(['no-such-model'])
  t.diagnostic([...refused, ...unchecked].join(' | '))
  assert.equal(refused.length, 1)
  assert.match(refused[0], /no-such-model/)
  assert.match(refused[0], /pick another/)
})
