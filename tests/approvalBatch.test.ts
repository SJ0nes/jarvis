import { test } from 'node:test'
import assert from 'node:assert/strict'
import { approvalBatchText, checkApprovalBatch, createWaitTracker, type Refusal } from '../src/main/waiting.ts'
import { leadState } from '../src/main/leadState.ts'

const k = (n: number): string => n.toString(16).padStart(16, '0')
const ref = (lead: string, n: number, at = 1000): Refusal => ({ lead, key: k(n), reason: 'r', what: `action ${n}`, at })

test('known() holds verified refusals only, bounded, oldest out', () => {
  const t = createWaitTracker({ maxKnown: 2 })
  t.refusal(ref('a', 1))
  t.refusal(ref('a', 2))
  assert.deepEqual(t.known(k(1)), { lead: 'a', what: 'action 1', at: 1000, reason: 'r' })
  t.refusal(ref('a', 3))
  assert.equal(t.known(k(1)), null)
  assert.ok(t.known(k(3)))
  t.refusal({ lead: 'a', key: '', reason: '', what: 'big', at: 1, tooLarge: true })
  assert.equal(t.known(''), null)
  assert.equal(t.known('zz'), null)
  t.refusal({ lead: 'a', key: 'nothex', reason: '', what: 'x', at: 1 })
  assert.equal(t.known('nothex'), null)
})

test('guardState follows pending, reported and cleared', () => {
  const t = createWaitTracker()
  assert.equal(t.guardState('a'), null)
  t.refusal(ref('a', 1))
  assert.equal(t.guardState('a'), 'pending')
  assert.equal(t.guardState('b'), null)
  t.turnEnded('a')
  assert.equal(t.guardState('a'), 'reported')
  t.refusal(ref('a', 2))
  assert.equal(t.guardState('a'), 'pending')
  t.cleared('a')
  assert.equal(t.guardState('a'), null)
})

test('cleared keeps known keys (one approval must not lose the others\' wording); forgetKnown drops that lead\'s only', () => {
  const t = createWaitTracker()
  t.refusal(ref('a', 1))
  t.refusal(ref('b', 2))
  t.cleared('a')
  assert.ok(t.known(k(1)))
  t.forgetKnown('a')
  assert.equal(t.known(k(1)), null)
  assert.ok(t.known(k(2)))
})

const seen = new Map([
  [k(1), { lead: 'a', what: 'one' }],
  [k(2), { lead: 'a', what: 'two' }],
  [k(3), { lead: 'b', what: 'three' }]
])
const look = (key: string) => seen.get(key) ?? null

test('checkApprovalBatch accepts known keys for the lead and dedupes', () => {
  const r = checkApprovalBatch([k(1), k(2), k(1)], 'a', look)
  assert.deepEqual(r, { ok: true, items: [{ key: k(1), what: 'one' }, { key: k(2), what: 'two' }] })
})

test('checkApprovalBatch refuses empty, too many, malformed, unseen and other-lead keys', () => {
  const bad = (keys: string[], max?: number) => {
    const r = checkApprovalBatch(keys, 'a', look, max)
    assert.equal(r.ok, false)
    return r.ok ? '' : r.error
  }
  bad([])
  assert.match(bad([k(1), k(2)], 1), /more than the 1/)
  assert.match(bad(['ABCDEF0123456789']), /not a 16-character/)
  assert.match(bad(['short']), /not a 16-character/)
  assert.match(bad([k(1), k(9)]), new RegExp(`${k(9)} is not in the guard's log, so Jarvis cannot word it; ask for it on its own`))
  assert.match(bad([k(1), k(3)]), /different lead/)
})

test('approvalBatchText lists every item, never "and N more"', () => {
  const items = Array.from({ length: 12 }, (_, n) => ({ key: k(n), what: `do ${n}` }))
  const text = approvalBatchText('lead-x', items)
  const lines = text.split('\n')
  assert.equal(lines[0], 'lead-x asks to run these 12 actions, approved or refused together:')
  assert.equal(lines.length, 13)
  assert.equal(lines[1], `1. do 0 (key ${k(0)})`)
  assert.equal(lines[12], `12. do 11 (key ${k(11)})`)
  assert.doesNotMatch(text, /more/)
})

const base = { status: 'working', hasTask: true, guard: null }
test('leadState labels', () => {
  assert.equal(leadState({ ...base, starting: true }), 'starting')
  assert.equal(leadState({ ...base, paused: true }), 'paused (over budget)')
  assert.equal(leadState({ ...base, guard: 'pending', status: 'done' }), 'waiting on the guard')
  assert.equal(leadState({ ...base, guard: 'pending' }), 'working, with refused actions waiting for approval')
  assert.equal(leadState({ ...base, guard: 'reported', background: 1 }), 'turn ended, 1 background task still running, with refused actions waiting for approval')
  assert.equal(leadState({ ...base, guard: 'reported', status: 'done' }), 'waiting on the guard')
  assert.equal(leadState({ ...base, status: 'done', openQuestion: 'q4' }), 'waiting on the user (inbox item q4)')
  assert.equal(leadState({ ...base, status: 'needs' }), 'waiting on a question')
  assert.equal(leadState({ ...base, background: 2 }), 'turn ended, 2 background tasks still running')
  assert.equal(leadState({ ...base, background: 0 }), 'working')
  assert.equal(leadState(base), 'working')
  assert.equal(leadState({ ...base, status: 'done', hasTask: false }), 'finished (no open task)')
  assert.equal(leadState({ ...base, status: 'idle', hasTask: false }), 'finished (no open task)')
  assert.equal(leadState({ ...base, status: 'done' }), 'idle, turn ended (task still open)')
  assert.equal(leadState({ ...base, status: 'idle' }), 'idle, turn ended (task still open)')
})

test('leadState precedence: exited beats paused, paused beats the rest', () => {
  assert.equal(leadState({ ...base, exited: true, paused: true, guard: 'pending' }), 'exited')
  assert.equal(leadState({ ...base, paused: true, guard: 'pending', openQuestion: 'q1' }), 'paused (over budget)')
  assert.equal(leadState({ ...base, guard: 'pending', openQuestion: 'q1', status: 'needs' }), 'waiting on the guard')
  assert.equal(leadState({ ...base, openQuestion: 'q1', status: 'needs' }), 'waiting on the user (inbox item q1)')
})
