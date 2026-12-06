import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfirmer, isClearYes, type Change, type Done } from '../src/main/voiceConfirm.ts'

function setup(opts: { windowMs?: number; undoMs?: number } = {}) {
  let t = 1_000
  const c = createConfirmer({ now: () => t, ...opts })
  const calls = { apply: 0, undo: 0 }
  const undo: Change = { readBack: 'Switch it back.', apply: () => { calls.undo++; return { say: 'Switched back.', result: 'ok' } } }
  const change = (over: Partial<Change> = {}): Change => ({
    readBack: 'Turn the lamp on.',
    apply: () => { calls.apply++; return { say: 'Lamp is on.', result: 'ok', undo } },
    ...over
  })
  return { c, calls, change, undo, advance: (ms: number) => { t += ms } }
}

test('only the exact clear yes forms are a yes', () => {
  for (const y of ['yes', 'Yes.', 'yes please', 'Yes, do it', 'yes go ahead', 'Hey Jarvis, yes', 'ok jarvis yes please', 'okay jarvis yes', 'jarvis yes', 'yes, Jarvis', 'jarvis, yes do it, jarvis']) assert.equal(isClearYes(y), true, y)
  for (const n of ['yeah', 'yep', 'sure', 'ok', 'no', 'yes no', 'yes but not that one', 'yes. no', 'yes yes', 'maybe', '', 'do it', 'turn it off', 'yes please cancel', 'not yes', 'jarvis', 'hey jarvis hey jarvis yes', 'yes jarvis jarvis']) assert.equal(isClearYes(n), false, n)
})

test('ask reads back and holds; nothing applies without a clear yes', async () => {
  for (const n of ['yeah', 'yep', 'sure', 'ok', 'no', 'yes no', 'yes but not that one', 'yes. no', 'yes yes', 'maybe', '', 'do it', 'turn it off', 'yes please cancel', 'not yes']) {
    const { c, calls, change } = setup()
    const o = c.ask(change())
    assert.deepEqual(o, { say: 'Turn the lamp on. Say yes to do it.', result: 'asked' })
    assert.equal(c.pending(), true)
    assert.deepEqual(await c.answer(n), { say: 'Cancelled. Nothing changed.', result: 'cancelled' }, n)
    assert.equal(c.pending(), false)
    assert.equal(calls.apply, 0, n)
    assert.equal(await c.answer('yes'), null)
    assert.equal(calls.apply, 0)
  }
})

test('the data flag is carried to the read-back and the result, and never to the cancel, too-late or failed lines', async () => {
  const { c, calls, change, advance } = setup({ windowMs: 100 })
  const data = (): Change => change({ data: true, apply: () => ({ say: 'Lamp is on.', result: 'ok', data: true }) })
  assert.deepEqual(c.ask(data()), { say: 'Turn the lamp on. Say yes to do it.', result: 'asked', data: true })
  assert.deepEqual(await c.answer('yes'), { say: 'Lamp is on.', result: 'ok', data: true })

  c.ask(data())
  assert.deepEqual(await c.answer('no'), { say: 'Cancelled. Nothing changed.', result: 'cancelled' })
  c.ask(data())
  advance(100)
  assert.deepEqual(await c.answer('yes'), { say: 'Too late, so nothing changed.', result: 'too-late' })
  c.ask(data())
  advance(100)
  assert.deepEqual(c.expire(), { say: 'No answer, so I cancelled it. Nothing changed.', result: 'timed-out' })
  c.ask(change({ data: true, apply: () => { throw new Error('x') } }))
  assert.deepEqual(await c.answer('yes'), { say: 'Sorry, that failed, so it may not have changed.', result: 'failed' })
  assert.equal(calls.apply, 0)
  // A change that is not data says nothing about it.
  assert.deepEqual(c.ask(change()), { say: 'Turn the lamp on. Say yes to do it.', result: 'asked' })
})

test('nothing held: answer is null', async () => {
  assert.equal(await setup().c.answer('yes'), null)
})

test('a yes applies exactly once', async () => {
  const { c, calls, change } = setup()
  c.ask(change())
  assert.deepEqual(await c.answer('yes please'), { say: 'Lamp is on.', result: 'ok' })
  assert.equal(calls.apply, 1)
  assert.equal(c.pending(), false)
  assert.equal(await c.answer('yes'), null)
  assert.equal(calls.apply, 1)
})

test('concurrent yes does not apply twice', async () => {
  const { c, calls, change } = setup()
  let release!: (d: Done) => void
  c.ask(change({ apply: () => { calls.apply++; return new Promise<Done>((r) => { release = r }) } }))
  const first = c.answer('yes')
  assert.equal(await c.answer('yes'), null)
  release({ say: 'Done.', result: 'ok' })
  assert.deepEqual(await first, { say: 'Done.', result: 'ok' })
  assert.equal(calls.apply, 1)
})

test('timeout via expire applies nothing', async () => {
  const { c, calls, change, advance } = setup()
  c.ask(change())
  assert.equal(c.expire(), null)
  advance(14_999)
  assert.equal(c.pending(), true)
  assert.equal(c.expire(), null)
  advance(1)
  assert.equal(c.pending(), false)
  assert.deepEqual(c.expire(), { say: 'No answer, so I cancelled it. Nothing changed.', result: 'timed-out' })
  assert.equal(c.expire(), null)
  assert.equal(await c.answer('yes'), null)
  assert.equal(calls.apply, 0)
})

test('a late yes, including exactly at the window, applies nothing', async () => {
  for (const wait of [15_000, 20_000]) {
    const { c, calls, change, advance } = setup()
    c.ask(change())
    advance(wait)
    assert.deepEqual(await c.answer('yes'), { say: 'Too late, so nothing changed.', result: 'too-late' })
    assert.equal(calls.apply, 0)
    assert.equal(c.pending(), false)
  }
  const { c, calls, change, advance } = setup({ windowMs: 5_000 })
  c.ask(change())
  advance(4_999)
  assert.equal((await c.answer('yes'))?.result, 'ok')
  assert.equal(calls.apply, 1)
})

test('cancel clears a hold without applying', async () => {
  const { c, calls, change } = setup()
  assert.equal(c.cancel(), null)
  c.ask(change())
  assert.deepEqual(c.cancel(), { say: 'Cancelled. Nothing changed.', result: 'cancelled' })
  assert.equal(c.pending(), false)
  assert.equal(await c.answer('yes'), null)
  assert.equal(calls.apply, 0)
})

test('a new ask drops the old hold unapplied', async () => {
  const { c, calls, change } = setup()
  c.ask(change())
  let second = 0
  c.ask(change({ readBack: 'Turn the lamp off.', apply: () => { second++; return { say: 'Lamp is off.', result: 'ok' } } }))
  assert.deepEqual(await c.answer('yes'), { say: 'Lamp is off.', result: 'ok' })
  assert.equal(calls.apply, 0)
  assert.equal(second, 1)
})

test('refuse never holds anything: undo with nothing to undo', async () => {
  const { c } = setup()
  assert.deepEqual(c.undo(), { kind: 'refuse', say: 'There is nothing to undo.', result: 'nothing-to-undo' })
  assert.equal(c.pending(), false)
  assert.equal(await c.answer('yes'), null)
})

test('a failed apply says so and leaves nothing to undo', async () => {
  const { c, change } = setup()
  c.ask(change())
  assert.equal((await c.answer('yes'))?.result, 'ok')
  c.ask(change({ apply: () => { throw new Error('boom') } }))
  assert.deepEqual(await c.answer('yes'), { say: 'Sorry, that failed, so it may not have changed.', result: 'failed' })
  assert.equal(c.undo().kind, 'refuse')
  c.ask(change({ apply: () => Promise.reject(new Error('boom')) }))
  assert.equal((await c.answer('yes'))?.result, 'failed')
  assert.equal(c.undo().kind, 'refuse')
})

test('undo is offered once, read back via ask, and applying it calls the undo apply', async () => {
  const { c, calls, change, undo } = setup()
  c.ask(change())
  await c.answer('yes')
  const p = c.undo()
  assert.equal(p.kind, 'confirm')
  if (p.kind !== 'confirm') return
  assert.equal(p.change, undo)
  // asked but not applied: still offered
  assert.equal(c.undo().kind, 'confirm')
  assert.deepEqual(c.ask(p.change), { say: 'Switch it back. Say yes to do it.', result: 'asked' })
  assert.equal(calls.undo, 0)
  assert.deepEqual(await c.answer('yes'), { say: 'Switched back.', result: 'ok' })
  assert.equal(calls.undo, 1)
  assert.equal(c.undo().kind, 'refuse')
})

test('a cancelled undo stays available', async () => {
  const { c, calls, change } = setup()
  c.ask(change())
  await c.answer('yes')
  const p = c.undo()
  assert.equal(p.kind, 'confirm')
  if (p.kind !== 'confirm') return
  c.ask(p.change)
  await c.answer('no')
  assert.equal(calls.undo, 0)
  assert.equal(c.undo().kind, 'confirm')
})

test('undo is only offered within undoMs of the change being applied', async () => {
  const { c, change, advance } = setup()
  c.ask(change())
  await c.answer('yes')
  advance(10 * 60_000 - 1)
  assert.equal(c.undo().kind, 'confirm')
  advance(1)
  assert.deepEqual(c.undo(), { kind: 'refuse', say: 'There is nothing to undo.', result: 'nothing-to-undo' })
  const s = setup({ undoMs: 1_000 })
  s.c.ask(s.change())
  await s.c.answer('yes')
  s.advance(1_001)
  assert.equal(s.c.undo().kind, 'refuse')
})

test('a change without an undo leaves nothing to undo, and replaces an earlier undo', async () => {
  const { c, change } = setup()
  c.ask(change())
  await c.answer('yes')
  c.ask(change({ apply: () => ({ say: 'Done.', result: 'ok' }) }))
  await c.answer('yes')
  assert.equal(c.undo().kind, 'refuse')
})

test('applying an undo allows a redo only if that Done has one', async () => {
  const { c, calls } = setup()
  const redo: Change = { readBack: 'Do it again.', apply: () => { calls.apply++; return { say: 'Again.', result: 'ok' } } }
  const undo: Change = { readBack: 'Undo.', apply: () => ({ say: 'Undone.', result: 'ok', undo: redo }) }
  c.ask({ readBack: 'Go.', apply: () => ({ say: 'Went.', result: 'ok', undo }) })
  await c.answer('yes')
  const u = c.undo()
  assert.equal(u.kind, 'confirm')
  if (u.kind !== 'confirm') return
  c.ask(u.change)
  await c.answer('yes')
  const r = c.undo()
  assert.equal(r.kind, 'confirm')
  if (r.kind !== 'confirm') return
  assert.equal(r.change, redo)
  c.ask(r.change)
  await c.answer('yes')
  assert.equal(calls.apply, 1)
  assert.equal(c.undo().kind, 'refuse')
})
