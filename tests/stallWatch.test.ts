import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dueCount, STALL_MS, stepStall,type StallFacts, type StallSession, type StallState } from '../src/main/stallWatch.ts'

const session = (o: Partial<StallSession> = {}): StallSession => ({ lead: true, status: 'idle', openTask: true, compacting: false, ...o })
const facts = (sessions: StallSession[] = [session()], queued = 0): StallFacts => ({ sessions, queued })

/** Looks at each time in turn, and says at which ones it fired. */
function run(steps: [number, StallFacts][], state: StallState = { since: null, fired: false }): { fired: number[]; state: StallState } {
  const fired: number[] = []
  for (const [at, f] of steps) {
    const out = stepStall(state, f, at)
    state = out.state
    if (out.fire) fired.push(at)
  }
  return { fired, state }
}

test('only queued starts that are due are counted', () => {
  assert.equal(dueCount([{ startAt: 999 }, { startAt: 1000 }, { startAt: 1001 }], 1000), 2)
  assert.equal(dueCount([{ startAt: 5000 }], 1000), 0)
})

test('fires at 5:00 with an open task and nothing working, not at 4:59', () => {
  assert.equal(STALL_MS, 300_000)
  assert.deepEqual(run([[0, facts()], [299_000, facts()]]).fired, [])
  assert.deepEqual(run([[0, facts()], [299_000, facts()], [300_000, facts()]]).fired, [300_000])
})

test('each kind of work keeps it silent and restarts the clock', () => {
  const working: StallSession[] = [
    session({ status: 'working' }),
    session({ background: 1 }),
    session({ openTask: false, background: 2, status: 'working', turnEnded: true }),
    session({ lead: false, openTask: false, status: 'working', turnEnded: false }),
    session({ compacting: true })
  ]
  for (const w of working) {
    const busy = facts([session(), w])
    assert.deepEqual(run([[0, busy], [600_000, busy]]).fired, [], JSON.stringify(w))
    assert.deepEqual(run([[0, facts()], [200_000, busy], [201_000, facts()], [500_000, facts()], [501_000, facts()]]).fired, [501_000], JSON.stringify(w))
  }
})

test('a turn that ended with nothing in the background is not work', () => {
  const rest = facts([session({ status: 'working', turnEnded: true, background: 0 })])
  assert.deepEqual(run([[0, rest], [300_000, rest]]).fired, [300_000])
})

test('silent with no open task and an empty queue; the clock starts when a task appears', () => {
  const none = facts([session({ openTask: false })])
  assert.deepEqual(run([[0, none], [600_000, none]]).fired, [])
  assert.deepEqual(run([[0, none], [600_000, facts()], [899_000, facts()], [900_000, facts()]]).fired, [900_000])
  // Nothing expected for a moment restarts the clock.
  assert.deepEqual(run([[0, facts()], [200_000, none], [201_000, facts()], [500_000, facts()]]).fired, [])
})

test('a queue alone counts; a paused task alone does not', () => {
  const queued = facts([], 1)
  assert.deepEqual(run([[0, queued], [300_000, queued]]).fired, [300_000])
  // The core reports a paused task as not open.
  const paused = facts([session({ openTask: false })])
  assert.deepEqual(run([[0, paused], [900_000, paused]]).fired, [])
})

test('fires once per stall and re-arms only after work', () => {
  const first = run([[0, facts()], [300_000, facts()], [900_000, facts()]])
  assert.deepEqual(first.fired, [300_000])
  // Nothing expected for a while is not work: it stays disarmed.
  const none = facts([session({ openTask: false })])
  const quiet = run([[901_000, none], [902_000, facts()], [1_500_000, facts()]], first.state)
  assert.deepEqual(quiet.fired, [])
  const again = run([[1_501_000, facts([session({ status: 'working' })])], [1_502_000, facts()], [1_802_000, facts()]], quiet.state)
  assert.deepEqual(again.fired, [1_802_000])
})

test('a Director or front voice turn restarts the clock but does not re-arm', () => {
  const turn = facts([session(), session({ lead: false, openTask: false, status: 'working' })])
  const first = run([[0, facts()], [300_000, facts()]])
  const after = run([[3_000_000, turn], [3_001_000, facts()], [3_301_000, facts()], [4_000_000, facts()]], first.state)
  assert.deepEqual(after.fired, [])
  const next = run([[4_001_000, facts([session({ status: 'working' })])], [4_002_000, facts()], [4_302_000, facts()]], after.state)
  assert.deepEqual(next.fired, [4_302_000])
})

test('background work in any session and a pending compaction re-arm', () => {
  for (const w of [session({ lead: false, openTask: false, background: 1 }), session({ compacting: true })]) {
    const first = run([[0, facts()], [300_000, facts()]])
    assert.deepEqual(run([[400_000, facts([session(), w])], [401_000, facts()], [701_000, facts()]], first.state).fired, [701_000], JSON.stringify(w))
  }
})
