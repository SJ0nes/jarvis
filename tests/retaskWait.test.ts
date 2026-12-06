import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { COMPACT_GIVE_UP_MS, compactCommand, queueGoal, type Slot } from '../src/main/retaskWait.ts'

/** A stand-in lead: what was typed into it, what its transcript holds, and what the Director was told. */
function lead(t: TestContext, o: { compactTyped?: boolean; goalTyped?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
  const typed: string[] = []
  const told: string[] = []
  const lines: string[] = []
  const slot: Slot = {}
  const deps = {
    compact: async () => {
      typed.push('/compact')
      return o.compactTyped ?? true
    },
    tail: () => lines,
    gaveUp: () => void told.push('gave up'),
    failed: () => void told.push('failed')
  }
  const goal = (name: string, wanted = () => true) => ({
    wanted,
    type: async () => {
      typed.push(name)
      return o.goalTyped ?? true
    }
  })
  /** Moves the clock a second at a time, letting promises run in between. */
  const pass = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0; left -= 1000) {
      t.mock.timers.tick(Math.min(1000, left))
      await new Promise((r) => setImmediate(r))
    }
  }
  const boundary = (trigger: 'manual' | 'auto', at = Date.now()) =>
    lines.push(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger }, timestamp: new Date(at).toISOString() }))
  return { slot, deps, goal, typed, told, pass, boundary }
}

test('returns at once with no hook, and types the goal only once the transcript shows the manual boundary', async (t) => {
  const l = lead(t)
  l.boundary('manual', Date.now() - 60_000) // an older compaction does not count
  let returned = false
  void Promise.resolve(queueGoal(l.slot, l.deps, l.goal('goal'))).then(() => (returned = true))
  await l.pass(999)
  assert.equal(returned, true)
  await l.pass(20 * 60_000)
  assert.deepEqual(l.typed, ['/compact'])
  assert.ok(l.slot.compactWaiter, 'delivery still reads as pending')
  l.boundary('manual')
  await l.pass(5000)
  assert.deepEqual(l.typed, ['/compact', 'goal'])
  assert.equal(l.slot.compactWaiter, undefined)
  assert.deepEqual(l.told, [])
})

test('the /compact line keeps the goal text, on one line and cut at 300', () => {
  assert.equal(compactCommand('fix the tests\n\n  across  classes'), '/compact Keep only what this next goal needs: fix the tests across classes')
  assert.equal(compactCommand('s'.repeat(400)), `/compact Keep only what this next goal needs: ${'s'.repeat(300)}`)
})

test('the hook alone does not end the wait: it looks again 1 s later for the manual boundary', async (t) => {
  const l = lead(t)
  void queueGoal(l.slot, l.deps, l.goal('goal'))
  await l.pass(500)
  l.slot.compactWaiter?.hook()
  await l.pass(2000)
  assert.deepEqual(l.typed, ['/compact'])
  l.slot.compactWaiter?.hook()
  t.mock.timers.tick(250)
  l.boundary('manual') // written after the hook fired
  await l.pass(2000)
  assert.deepEqual(l.typed, ['/compact', 'goal'])
})

test('an auto compaction does not count, even when its boundary is written after the hook', async (t) => {
  const l = lead(t)
  void queueGoal(l.slot, l.deps, l.goal('goal'))
  await l.pass(1000)
  l.slot.compactWaiter?.hook()
  t.mock.timers.tick(250)
  l.boundary('auto')
  await l.pass(10_000)
  assert.deepEqual(l.typed, ['/compact'])
  l.boundary('manual')
  await l.pass(5000)
  assert.deepEqual(l.typed, ['/compact', 'goal'])
})

test('with no readable transcript the hook ends the wait', async (t) => {
  const l = lead(t)
  l.deps.tail = () => {
    throw new Error('no transcript')
  }
  void queueGoal(l.slot, l.deps, l.goal('goal'))
  await l.pass(10_000)
  assert.deepEqual(l.typed, ['/compact'])
  l.slot.compactWaiter?.hook()
  await l.pass(3000)
  assert.deepEqual(l.typed, ['/compact', 'goal'])
})

test('with done() the goal is typed once it turns true and not before', async (t) => {
  const l = lead(t)
  let finished: boolean | null = false
  void queueGoal(l.slot, { ...l.deps, done: () => finished }, l.goal('goal'))
  l.boundary('manual') // the compact boundary is ignored when done() is given
  await l.pass(10_000)
  assert.deepEqual(l.typed, ['/compact'])
  finished = null
  await l.pass(10_000)
  assert.deepEqual(l.typed, ['/compact'])
  finished = true
  await l.pass(5000)
  assert.deepEqual(l.typed, ['/compact', 'goal'])
  assert.equal(l.slot.compactWaiter, undefined)
})

test('after 30 min without compaction the goal is not typed and the Director is told', async (t) => {
  const l = lead(t)
  void queueGoal(l.slot, l.deps, l.goal('goal'))
  await l.pass(COMPACT_GIVE_UP_MS + 5000)
  assert.deepEqual(l.typed, ['/compact'])
  assert.deepEqual(l.told, ['gave up'])
  assert.equal(l.slot.compactWaiter, undefined)
})

test('a second retask while waiting types no second /compact, only the newest goal', async (t) => {
  const l = lead(t)
  let first = true
  void queueGoal(l.slot, l.deps, l.goal('old', () => first))
  await l.pass(1000)
  first = false
  void queueGoal(l.slot, l.deps, l.goal('new'))
  l.boundary('manual')
  await l.pass(10_000)
  assert.deepEqual(l.typed, ['/compact', 'new'])
})

test('a task closed, a session ended or a shutdown types nothing', async (t) => {
  const l = lead(t)
  let open = true
  void queueGoal(l.slot, l.deps, l.goal('closed', () => open))
  await l.pass(1000)
  open = false
  l.boundary('manual')
  await l.pass(10_000)
  assert.deepEqual(l.typed, ['/compact'])

  void queueGoal(l.slot, l.deps, l.goal('exited'))
  await l.pass(1000)
  l.slot.compactWaiter?.cancel()
  l.boundary('manual')
  await l.pass(COMPACT_GIVE_UP_MS + 5000)
  assert.deepEqual(l.typed, ['/compact', '/compact'])
  assert.deepEqual(l.told, [])
})

test('cancelled during the pause before the goal: nothing is typed', async (t) => {
  const l = lead(t)
  void queueGoal(l.slot, l.deps, l.goal('goal'))
  await l.pass(1000)
  l.boundary('manual')
  await l.pass(2000) // seen by the poll; the 1 s pause is running
  l.slot.compactWaiter?.cancel()
  await l.pass(5000)
  assert.deepEqual(l.typed, ['/compact'])
})

test('a /compact that cannot be typed sends the goal straight away, and a goal that cannot be is reported', async (t) => {
  const l = lead(t, { compactTyped: false, goalTyped: false })
  void queueGoal(l.slot, l.deps, l.goal('goal'))
  await l.pass(3000)
  assert.deepEqual(l.typed, ['/compact', 'goal'])
  assert.deepEqual(l.told, ['failed'])
})
