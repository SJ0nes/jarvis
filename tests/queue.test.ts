import test from 'node:test'
import assert from 'node:assert/strict'
import { afterStartError, cancelQueued, listQueued, loadQueue, withIds, type Queued } from '../src/main/queue.ts'

const q = (o: Partial<Queued> = {}): Queued => ({ id: 's1', project: 'alpha', goal: 'do the thing', model: 'sonnet', effort: 'medium', estimate: { minutes: 30, tokens: 100000 }, startAt: Date.parse('2026-11-24T10:00:00Z'), tries: 0, ...o })

test('withIds gives ids to entries that have none and keeps the ones that have', () => {
  const out = withIds([{ ...q({ id: 's4' }) }, { ...q(), id: undefined } as unknown as Queued, { ...q(), id: '' } as unknown as Queued])
  assert.deepEqual(out.map((e) => e.id), ['s4', 's5', 's6'])
  assert.equal(new Set(out.map((e) => e.id)).size, 3)
})

test('an already-running lead drops the start once, with no retry', () => {
  const r = afterStartError(q({ goal: 'g'.repeat(300) }), 'lead-alpha is already running; use message_lead', 1000, 'Alex')
  assert.equal(r.action, 'drop')
  if (r.action !== 'drop') return
  assert.match(r.line, /dropped/)
  assert.match(r.line, /lead-alpha/)
  assert.match(r.line, /queued goal/i)
  assert.match(r.line, /queue_lead/)
  assert.ok(r.line.includes('g'.repeat(160)) && !r.line.includes('g'.repeat(161)))
})

test('already running drops even after earlier tries', () => {
  assert.equal(afterStartError(q({ tries: 3 }), 'lead-alpha is already running; use message_lead', 0, 'Alex').action, 'drop')
})

test('does not fit retries in half an hour, three times only', () => {
  const r = afterStartError(q({ tries: 1 }), 'it does not fit what is left', 1000, 'Alex')
  assert.equal(r.action, 'retry')
  if (r.action === 'retry') assert.deepEqual([r.entry.startAt, r.entry.tries, r.entry.id], [1000 + 30 * 60_000, 2, 's1'])
  assert.equal(afterStartError(q({ tries: 3 }), 'it does not fit', 0, 'Alex').action, 'fail')
})

test('any other error fails with the error in the line', () => {
  const r = afterStartError(q(), 'no project named alpha in the map', 0, 'Alex')
  assert.equal(r.action, 'fail')
  if (r.action === 'fail') assert.match(r.line, /no project named alpha/)
})

test('listQueued shows each start, and says none when empty', () => {
  assert.equal(listQueued([], 'UTC'), 'none queued')
  const t = listQueued([q({ goal: 'x'.repeat(200), browser: true }), q({ id: 's2', project: 'beta', tries: 2 })], 'UTC')
  assert.match(t, /^s1 · alpha · due 10:00 · sonnet, medium · tries 0 · browser · /)
  assert.match(t, /s2 · beta · due 10:00 · sonnet, medium · tries 2/)
  assert.ok(t.includes('x'.repeat(160)) && !t.includes('x'.repeat(161)))
  assert.equal(t.split('\n').length, 2)
})

test('loadQueue reads the old array and the new shape, and the counter never falls back', () => {
  const old = loadQueue([q({ id: 's3' }), q({ id: 's5' })])
  assert.deepEqual([old.items.length, old.next], [2, 6])
  // s7 was cancelled: the saved counter stays ahead of the entries left
  const now = loadQueue({ next: 8, items: [q({ id: 's3' })] })
  assert.deepEqual([now.items.length, now.next], [1, 8])
  assert.equal(loadQueue({ next: 2, items: [q({ id: 's9' })] }).next, 10)
  assert.equal(loadQueue({ next: 'x', items: 'y' }).next, 1)
  assert.equal(loadQueue(null).next, 1)
})

test('cancelQueued removes one by id, and an unknown id lists the ids', () => {
  const list = [q(), q({ id: 's2' })]
  const ok = cancelQueued(list, 's1')
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual([ok.queue.map((e) => e.id), ok.removed.id], [['s2'], 's1'])
  assert.equal(list.length, 2)
  const bad = cancelQueued(list, 's9')
  assert.equal(bad.ok, false)
  if (!bad.ok) assert.match(bad.error, /s9.*s1, s2.*starting right now/)
  const none = cancelQueued([], 's1')
  assert.equal(none.ok, false)
  if (!none.ok) assert.match(none.error, /none queued/)
})
