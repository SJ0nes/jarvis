import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReplyQueue } from '../src/renderer/src/turns.ts'

/** A clock the tests move by hand. */
function clock() {
  let now = 0
  let next = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimer: (fn: () => void, ms: number): number => {
      timers.set(next, { at: now + ms, fn })
      return next++
    },
    clearTimer: (t: unknown): void => void timers.delete(t as number),
    advance(ms: number): void {
      const end = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].fn()
      }
      now = end
    }
  }
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r))
}
function rig() {
  const c = clock()
  const said: string[] = []
  const held: string[] = []
  const q = createReplyQueue({ speak: async (t) => (said.push(t), true), held: (t) => held.push(t), ...c })
  return { c, said, held, q }
}
const Q = 'Shall I start the build?'

test('an event reply is held while the last spoken reply is an unanswered question, even with nothing else queued', async () => {
  const { said, held, q } = rig()
  q.push(Q)
  await flush()
  assert.deepEqual(said, [Q])
  q.push('Alpha finished.')
  await flush()
  assert.deepEqual(said, [Q])
  assert.deepEqual(held, ['Alpha finished.'])
  assert.ok(q.holding())
})

test('after the answer, the reply to it is spoken first, then the held one', async () => {
  const { said, q } = rig()
  q.push(Q)
  await flush()
  q.push('Alpha finished.')
  q.answered()
  await flush()
  assert.deepEqual(said, [Q])
  q.push('Starting the build.', { first: true })
  await flush()
  assert.deepEqual(said, [Q, 'Starting the build.', 'Alpha finished.'])
  assert.ok(!q.holding())
})

test('with no answer the held reply is spoken after 3 minutes', async () => {
  const { c, said, q } = rig()
  q.push(Q)
  await flush()
  q.push('Alpha finished.')
  await flush()
  c.advance(179_000)
  await flush()
  assert.equal(said.length, 1)
  c.advance(2000)
  await flush()
  assert.deepEqual(said, [Q, 'Alpha finished.'])
})

test('after an answer with no reply, the held reply waits only for the response timeout', async () => {
  const { c, said, q } = rig()
  q.push(Q)
  await flush()
  q.push('Alpha finished.')
  q.answered()
  c.advance(91_000)
  await flush()
  assert.deepEqual(said, [Q, 'Alpha finished.'])
})

test('an urgent reply interrupts the hold; a non-urgent one stays held', async () => {
  const { said, held, q } = rig()
  q.push(Q)
  await flush()
  q.push('Routine news.')
  q.push('Production is down.', { urgent: true })
  await flush()
  assert.deepEqual(said, [Q, 'Production is down.'])
  q.push('More routine news.')
  await flush()
  assert.deepEqual(said, [Q, 'Production is down.'])
  assert.deepEqual(held, ['Routine news.', 'More routine news.'])
  assert.ok(q.holding())
})

test('the reply to the user is never held during a question wait', async () => {
  const { said, held, q } = rig()
  q.push(Q)
  await flush()
  q.push('Yes, starting.', { first: true })
  await flush()
  assert.deepEqual(said, [Q, 'Yes, starting.'])
  assert.deepEqual(held, [])
})

test('a reply that is not a question leaves no hold', async () => {
  const { said, held, q } = rig()
  q.push('Alpha finished.')
  await flush()
  q.push('Beta finished.')
  await flush()
  assert.deepEqual(said, ['Alpha finished.', 'Beta finished.'])
  assert.deepEqual(held, [])
  assert.ok(!q.holding())
})

test('next() releases held replies and clear() drops them', async () => {
  const { c, said, q } = rig()
  q.push(Q)
  await flush()
  q.push('Alpha finished.')
  await flush()
  q.next()
  await flush()
  assert.deepEqual(said, [Q, 'Alpha finished.'])
  q.push('Gamma?')
  await flush()
  q.push('Delta finished.')
  await flush()
  assert.equal(q.size(), 1)
  q.clear()
  c.advance(300_000)
  await flush()
  assert.deepEqual(said, [Q, 'Alpha finished.', 'Gamma?'])
  assert.equal(q.size(), 0)
  assert.ok(!q.holding())
})

test('an urgent reply does not cut in while the user is talking over Jarvis', async () => {
  const { said, q } = rig()
  q.push('Here is the long readout.')
  q.push('And one more thing.')
  q.pause()
  await flush()
  q.push('Production is down.', { urgent: true })
  await flush()
  assert.deepEqual(said, ['Here is the long readout.'])
  q.next()
  await flush()
  assert.deepEqual(said, ['Here is the long readout.', 'Production is down.', 'And one more thing.'])
})

test('nothing starts while the user is taking their turn: not a reply to them, not an urgent one', async () => {
  const { said, q } = rig()
  q.userTurn(true)
  q.push('Here is your answer, Pat.', { first: true })
  q.push('Production is down.', { urgent: true })
  q.push('Alpha finished.')
  await flush()
  assert.deepEqual(said, [])
  q.userTurn(false)
  await flush()
  assert.deepEqual([...said].sort(), ['Alpha finished.', 'Here is your answer, Pat.', 'Production is down.'])
  assert.equal(said[2], 'Alpha finished.')
})

test('a reply that arrives during the user turn waits for Jarvis answer to that turn', async () => {
  const { said, q } = rig()
  q.userTurn(true)
  q.push('Alpha finished.')
  await flush()
  q.answered()
  q.userTurn(false)
  await flush()
  assert.deepEqual(said, [])
  q.push('Starting the build.', { first: true })
  await flush()
  assert.deepEqual(said, ['Starting the build.', 'Alpha finished.'])
})

test('a user turn that ends with no answer (noise) lets the waiting reply be spoken', async () => {
  const { said, q } = rig()
  q.userTurn(true)
  q.push('Alpha finished.')
  await flush()
  assert.deepEqual(said, [])
  q.userTurn(false)
  await flush()
  assert.deepEqual(said, ['Alpha finished.'])
})

test('a reply held behind a user turn is still released after the response timeout', async () => {
  const { c, said, q } = rig()
  q.userTurn(true)
  q.push('Alpha finished.')
  q.answered()
  q.userTurn(false)
  await flush()
  c.advance(89_000)
  await flush()
  assert.deepEqual(said, [])
  c.advance(2000)
  await flush()
  assert.deepEqual(said, ['Alpha finished.'])
})

test('a reply stopped before any of it played, because Pat began talking, is said after the turn, not lost', async () => {
  const c = clock()
  const said: string[] = []
  let userOn = false
  // Rendering the voice takes a moment; whether the user is talking is checked just before it plays.
  const speak = async (t: string): Promise<boolean> => {
    await new Promise((r) => setImmediate(r))
    if (userOn) return false
    said.push(t)
    return true
  }
  const q = createReplyQueue({ speak, ...c })
  // The voice is still being rendered when the user starts: the queue has already taken the reply.
  q.push('Beta is done.')
  userOn = true
  q.userTurn(true)
  await flush()
  assert.deepEqual(said, [])
  assert.equal(q.size(), 1)
  userOn = false
  q.userTurn(false)
  await flush()
  assert.deepEqual(said, ['Beta is done.'])
})
