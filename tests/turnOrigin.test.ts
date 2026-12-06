import { test } from 'node:test'
import assert from 'node:assert/strict'
import { takeTurn, type EventFacts, type QueuedSend } from '../src/main/turnOrigin.ts'

const q = (...xs: ('desk' | 'discord' | 'event' | 'phone')[]): QueuedSend[] => xs.map((origin) => ({ origin, urgent: false }))

test('a desk message folded into an event turn makes it a desk turn, and the queue stays aligned', () => {
  const queue = q('event', 'desk', 'desk', 'desk')
  assert.equal(takeTurn(queue, 3).origin, 'desk')
  assert.equal(takeTurn(queue, 1).origin, 'desk')
  assert.equal(queue.length, 0)
})

test('an event-only turn is an event', () => {
  assert.equal(takeTurn(q('event'), 1).origin, 'event')
})

test('a phone message beats an event', () => {
  assert.equal(takeTurn(q('event', 'phone'), 2).origin, 'phone')
})

test('an empty queue is a phone turn', () => {
  assert.equal(takeTurn([], 1).origin, 'phone')
  assert.equal(takeTurn([], 0).origin, 'phone')
  assert.equal(takeTurn(q('event'), 2).origin, 'phone')
})

test('urgent is carried from any taken message', () => {
  const queue: QueuedSend[] = [{ origin: 'event', urgent: false }, { origin: 'event', urgent: true }]
  assert.deepEqual(takeTurn(queue, 2), { origin: 'event', urgent: true })
})

test('desk beats discord beats phone beats event', () => {
  assert.equal(takeTurn(q('discord', 'desk'), 2).origin, 'desk')
  assert.equal(takeTurn(q('phone', 'discord', 'event'), 3).origin, 'discord')
  assert.equal(takeTurn(q('event', 'discord'), 2).origin, 'discord')
  assert.equal(takeTurn(q('discord'), 1).origin, 'discord')
  assert.equal(takeTurn(q('phone', 'event'), 2).origin, 'phone')
})

const facts = (leads: string[], more: Partial<EventFacts> = {}): EventFacts => ({ leads, tellWhenDone: false, holdBack: false, approvalsSeen: 0, guardSendsSeen: 0, ...more })

test('a folded turn takes the OR of its event facts, and the earliest approval count', () => {
  const queue: QueuedSend[] = [
    { origin: 'event', urgent: false, facts: facts(['lead-a'], { tellWhenDone: true, approvalsSeen: 3 }) },
    { origin: 'event', urgent: false },
    { origin: 'event', urgent: false, facts: facts(['lead-b', 'lead-a'], { holdBack: true, approvalsSeen: 2 }) }
  ]
  assert.deepEqual(takeTurn(queue, 3).facts, { leads: ['lead-a', 'lead-b'], tellWhenDone: true, holdBack: true, approvalsSeen: 2, guardSendsSeen: 0 })
})

test('a folded turn that also took a send with no facts is held back', () => {
  const queue: QueuedSend[] = [{ origin: 'event', urgent: false, facts: facts(['lead-a'], { tellWhenDone: true }) }, { origin: 'event', urgent: false }]
  assert.equal(takeTurn(queue, 2).facts?.holdBack, true)
})

test('a turn that took no event facts has none', () => {
  assert.equal(takeTurn(q('event'), 1).facts, undefined)
  assert.equal(takeTurn([], 1).facts, undefined)
})
