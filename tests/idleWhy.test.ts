import { test } from 'node:test'
import assert from 'node:assert/strict'
import { atPrompt, hungLine, idleWhy, idleCheckDue, idleLine, interrupted, lastApiError, IDLE_AFTER } from '../src/main/idleWhy.ts'

test('interrupted: the last prompt or reply on the main chain is Claude Code\'s interruption record, from this turn', () => {
  const at = 1_000_000
  const rec = (o: object, ms = at + 10) => JSON.stringify({ timestamp: new Date(ms).toISOString(), ...o })
  const stop = (text = '[Request interrupted by user]', more: object = {}, ms?: number) => rec({ type: 'user', message: { content: [{ type: 'text', text }] }, ...more }, ms)
  const reply = rec({ type: 'assistant', message: { content: [] } })
  assert.equal(interrupted([reply, stop()], at), true)
  assert.equal(interrupted([reply, stop('[Request interrupted by user for tool use]'), rec({ type: 'system', subtype: 'turn_duration' }), rec({ type: 'file-history-snapshot' }), 'not json', ''], at), true)
  // Something came after it, it is a sub-agent's, it is from before this turn, or there is none.
  assert.equal(interrupted([stop(), reply], at), false)
  assert.equal(interrupted([stop(), rec({ type: 'user', message: { content: 'go on' } })], at), false)
  assert.equal(interrupted([stop(), rec({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'go on' } })], at), false)
  assert.equal(interrupted([reply, stop(undefined, { isSidechain: true })], at), false)
  assert.equal(interrupted([stop(undefined, {}, at - 5000)], at), false)
  assert.equal(interrupted([rec({ type: 'user', message: { content: [{ type: 'tool_result', content: '[Request interrupted by user]' }] } })], at), false)
  assert.equal(interrupted([], at), false)
})

test('hungLine: says it may be hung and that nothing was done to it', () => {
  assert.match(hungLine('Shop', 'lead-shop', 16), /Shop \(lead-shop\) may be hung.*16 min.*not typed into it or stopped it/s)
})

const base = { lastReply: 'Working on it.', lastError: null, guard: null, paneTail: '', turnsSinceTask: 2, background: 0 } as Parameters<typeof idleWhy>[0]
const why = (o: Partial<typeof base>) => idleWhy({ ...base, ...o })

test('each reason', () => {
  assert.equal(why({ lastError: 'API Error: 529 overloaded' }).reason, 'error')
  assert.equal(why({ lastError: 'x'.repeat(300) }).detail.length, 120)
  const g = why({ guard: 'pending' })
  assert.equal(g.reason, 'guard')
  assert.equal(g.needsUser, true)
  const p = why({ paneTail: '\x1b[1mDo you want to proceed?\x1b[0m\n❯ 1. Yes\n  2. No' })
  assert.equal(p.reason, 'permission')
  assert.equal(p.needsUser, true)
  assert.equal(why({ paneTail: 'Do you want to make this edit to a.ts?' }).reason, 'permission')
  assert.equal(why({ turnsSinceTask: 0 }).reason, 'never-started')
  const q = why({ lastReply: 'I did the first part. Should I also update the docs?' })
  assert.equal(q.reason, 'question')
  assert.equal(q.detail, 'Should I also update the docs?')
  assert.equal(q.needsUser, false)
  assert.equal(why({ lastReply: 'All done. Committed and checks pass.' }).reason, 'done')
  assert.equal(why({ lastReply: 'Waiting for the server.', background: 2 }).reason, 'background')
  assert.equal(why({}).reason, 'unclear')
  assert.equal(why({ lastReply: null }).reason, 'unclear')
})

test('precedence', () => {
  assert.equal(why({ lastError: 'e', guard: 'pending', paneTail: 'Do you want to proceed?', turnsSinceTask: 0 }).reason, 'error')
  assert.equal(why({ guard: 'reported', paneTail: 'Do you want to proceed?' }).reason, 'guard')
  assert.equal(why({ paneTail: 'Do you want to proceed?', turnsSinceTask: 0 }).reason, 'permission')
  assert.equal(why({ turnsSinceTask: 0, lastReply: 'Is it ok?' }).reason, 'never-started')
  assert.equal(why({ lastReply: 'Is it done? Finished?', background: 1 }).reason, 'question')
  assert.equal(why({ lastReply: 'Committed.', background: 1 }).reason, 'done')
})

test('guard reported with a helper running ends as background; without one it is still guard; a stuck lead is unclear', () => {
  assert.equal(why({ guard: 'reported', background: 1 }).reason, 'background')
  assert.equal(why({ guard: 'pending', background: 2, lastReply: 'Waiting.' }).reason, 'background')
  assert.equal(why({ guard: 'reported', background: 1, paneTail: 'Do you want to proceed?' }).reason, 'permission')
  assert.equal(why({ guard: 'reported', background: 1, lastError: 'e' }).reason, 'error')
  assert.equal(why({ guard: 'reported', background: 1, lastReply: 'Is it ok?' }).reason, 'question')
  assert.equal(why({ guard: 'reported', background: 0 }).reason, 'guard')
  assert.equal(why({ lastReply: null, background: 0 }).reason, 'unclear')
})

test('a lead with something running is never "never started"', () => {
  assert.equal(why({ turnsSinceTask: 0, background: 1 }).reason, 'background')
  assert.equal(why({ turnsSinceTask: 0, background: 1, lastReply: 'All done.' }).reason, 'background')
})

test('"not done" and "not finished" are not done', () => {
  assert.notEqual(why({ lastReply: 'The work is not done yet.' }).reason, 'done')
  assert.notEqual(why({ lastReply: 'Still not finished with the parser.' }).reason, 'done')
  assert.equal(why({ lastReply: 'Ready for review.' }).reason, 'done')
  assert.equal(why({ lastReply: 'Checks passed.' }).reason, 'done')
})

const due = { hasTask: true, paused: false, atPrompt: true, idleSince: 0 as number | null, now: IDLE_AFTER, reportedKey: null as string | null, key: 't1:0', openQuestion: false, deliveryPending: false }

test('idleCheckDue conditions', () => {
  assert.equal(IDLE_AFTER, 120_000)
  assert.equal(idleCheckDue(due), true)
  assert.equal(idleCheckDue({ ...due, now: IDLE_AFTER - 1 }), false)
  assert.equal(idleCheckDue({ ...due, hasTask: false }), false)
  assert.equal(idleCheckDue({ ...due, paused: true }), false)
  assert.equal(idleCheckDue({ ...due, atPrompt: false }), false)
  assert.equal(idleCheckDue({ ...due, idleSince: null }), false)
  assert.equal(idleCheckDue({ ...due, reportedKey: 't1:0' }), false)
  assert.equal(idleCheckDue({ ...due, reportedKey: 'old' }), true)
  assert.equal(idleCheckDue({ ...due, openQuestion: true }), false)
  assert.equal(idleCheckDue({ ...due, deliveryPending: true }), false)
})

test('idleLine: one line, reason in words, tag, sanitised goal', () => {
  const goal = 'Fix "the" thing\nnow\u0007 ' + 'x'.repeat(300)
  const l = idleLine('Shop', 'lead-shop', goal, { reason: 'question', detail: 'Ship it?', needsUser: false }, 3)
  assert.ok(l.startsWith('Idle: Shop (lead-shop) has sat at its prompt for 3 min with its task open'))
  assert.match(l, /last reply ended with a question: "Ship it\?"/)
  assert.match(l, /\[routine: act quietly if no user decision is needed\]/)
  assert.ok(!l.includes('\n'))
  assert.match(l, /Fix 'the' thing now x+/)
  assert.ok(l.length < 700)
  const w = (reason: Parameters<typeof idleLine>[3]['reason'], needsUser = false, detail = '') => idleLine('S', 's', 'g', { reason, detail, needsUser }, 2)
  assert.match(w('guard', true), /waiting on the guard.*\[needs the user\]/)
  assert.match(w('unclear'), /no reason could be read/)
  assert.match(w('done'), /says the work is done/)
  assert.match(w('background'), /background tasks are still running/)
  assert.match(w('never-started'), /not started on this task/)
  assert.match(w('permission', true), /permission prompt is showing/)
  assert.match(w('error', false, 'API Error'), /ended with an error: API Error/)
})

test('atPrompt: idle, done, or working with the turn ended', () => {
  assert.equal(atPrompt('idle', false), true)
  assert.equal(atPrompt('done'), true)
  assert.equal(atPrompt('working', true), true)
  assert.equal(atPrompt('working', false), false)
  assert.equal(atPrompt('working'), false)
  assert.equal(atPrompt('needs', true), false)
})

test('lastApiError reads the last assistant record only', () => {
  const err = JSON.stringify({ type: 'assistant', timestamp: '2026-11-10T19:46:19.062Z', isApiErrorMessage: true, error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your 5-hour limit" }] } })
  const ok = JSON.stringify({ type: 'assistant', timestamp: '2026-11-10T19:50:00.000Z', message: { content: [{ type: 'text', text: 'Fine.' }] } })
  const user = JSON.stringify({ type: 'user', timestamp: '2026-11-10T19:47:00.000Z', message: { content: 'go' } })
  assert.equal(lastApiError([user, err]), "You've hit your 5-hour limit")
  assert.equal(lastApiError([err, user]), "You've hit your 5-hour limit")
  assert.equal(lastApiError([err, ok]), null)
  assert.equal(lastApiError([err, 'not json', '']), "You've hit your 5-hour limit")
  assert.equal(lastApiError([err], Date.parse('2026-11-10T20:00:00Z')), null)
  assert.equal(lastApiError([JSON.stringify({ type: 'assistant', isApiErrorMessage: true, error: 'unknown', message: { content: [] } })]), 'unknown')
  assert.equal(lastApiError([]), null)
})

test('other negations of done are not done', () => {
  for (const reply of ["It isn't done.", "I haven't finished the migration.", 'Not committed yet.', 'Nothing is committed yet.']) {
    assert.notEqual(why({ lastReply: reply }).reason, 'done', reply)
  }
  assert.equal(why({ lastReply: 'Everything is committed.' }).reason, 'done')
})
