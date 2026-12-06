import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionLine, buildDigest, createPresence, finishedSince, isAlone, overturnEvent, parseActions, parseOverturn, presenceJson, readPresence, type DigestInput, type DirectorAction } from '../src/main/away.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 0, 5, 9, 5)
const act = (o: Partial<DirectorAction> = {}): DirectorAction => ({ at: T0, project: 'shop', lead: 'lead-1', kind: 'answered', what: 'told the lead to use staging', why: 'routine', alone: true, ...o })

test('an action line has time, project, what and why', () => {
  assert.equal(actionLine(act(), 'UTC'), '09:05 · shop · told the lead to use staging · why: routine')
})

test('no project reads Jarvis, no why reads n/a, text is one capped line', () => {
  assert.equal(actionLine(act({ project: null, why: '  ' }), 'UTC'), '09:05 · Jarvis · told the lead to use staging · why: n/a (no reason given)')
  const l = actionLine(act({ what: 'a\n\tb' + 'x'.repeat(300), why: 'y'.repeat(300) }), 'UTC')
  assert.ok(!/[\n\t]/.test(l))
  assert.ok(l.length <= '09:05 · shop · '.length + 200 + ' · why: '.length + 160)
  assert.match(l, /…/)
})

test('parseActions skips bad lines and wrong types', () => {
  const good = JSON.stringify(act())
  const text = [good, 'not json', '', JSON.stringify({ ...act(), at: 'x' }), JSON.stringify({ ...act(), kind: 'bogus' }), JSON.stringify({ ...act(), alone: 'yes' }), JSON.stringify({ ...act(), why: null, lead: null, project: null }), '[1]', 'null'].join('\n')
  const r = parseActions(text)
  assert.equal(r.length, 2)
  assert.equal(r[1]!.why, null)
})

test('parseActions keeps the push kinds', () => {
  const r = parseActions([JSON.stringify(act({ kind: 'pushed' })), JSON.stringify(act({ kind: 'push-refused' }))].join('\n'))
  assert.deepEqual(r.map((a) => a.kind), ['pushed', 'push-refused'])
})

test('a merged action parses and the overturn text gives a route to undo it', () => {
  const [a] = parseActions(JSON.stringify(act({ kind: 'merged', what: 'merged jarvis/x into main', alone: true })))
  assert.equal(a!.kind, 'merged')
  const items = [{ n: 1, text: actionLine(a!, 'UTC') }]
  const t = overturnEvent('Alex', items, { nums: [1], words: '' })
  assert.match(t, /merged jarvis\/x into main/)
  assert.match(t, /git revert -m 1/)
  assert.match(t, /merge_lead/)
})

test('presence: first run is not back; away after the gap', () => {
  const p = createPresence({})
  assert.deepEqual(p.seen(T0), { back: false, since: null })
  assert.equal(p.lastSeen(), T0)
  assert.equal(p.away(T0 + 29 * MIN), false)
  assert.equal(p.away(T0 + 30 * MIN), true)
  assert.deepEqual(p.seen(T0 + 10 * MIN), { back: false, since: T0 })
  assert.deepEqual(p.seen(T0 + 35 * MIN), { back: false, since: T0 + 10 * MIN })
  assert.deepEqual(p.seen(T0 + 80 * MIN), { back: true, since: T0 + 35 * MIN })
})

test('presence honours awayAfter and a stored lastSeen', () => {
  const p = createPresence({ awayAfter: 5 * MIN, lastSeen: T0 })
  assert.equal(p.away(T0 + 5 * MIN), true)
  assert.equal(p.seen(T0 + 6 * MIN).back, true)
  assert.equal(createPresence({}).away(T0), false)
})

test('presence file round trips and tolerates junk', () => {
  assert.equal(readPresence(presenceJson(T0)), T0)
  for (const t of ['', 'x', '{}', '{"lastSeen":"a"}', '[]', 'null', '{"lastSeen":null}']) assert.equal(readPresence(t), null)
})

const base = (o: Partial<DigestInput> = {}): DigestInput => ({
  name: 'the user', since: T0 - 3 * 60 * MIN, awaySince: T0 - 130 * MIN, now: T0,
  actions: [], finished: [], open: [], waiting: [], held: 0, reportId: 'inb-7', ...o,
})
const fin = { project: 'shop', lead: 'lead-1', goal: 'add search', outcome: 'search shipped', estimate: { minutes: 40, tokens: 300_000 }, used: { minutes: 32, tokens: 210_000 } }

test('nothing worth reporting gives null', () => {
  assert.equal(buildDigest(base(), 'UTC'), null)
  const open = [{ project: 'shop', lead: 'l', goal: 'g', state: 'working', estimate: null, used: { minutes: 3, tokens: 5 } }]
  assert.equal(buildDigest(base({ open, held: 4 }), 'UTC'), null)
})

test('a digest with actions, finished and waiting', () => {
  const d = buildDigest(base({
    actions: [act(), act({ at: T0 + MIN, project: null, kind: 'default', what: 'chose staging', why: null })],
    finished: [fin, { ...fin, lead: 'lead-2', estimate: null, used: { minutes: null, tokens: 1_200_000 } }],
    open: [{ project: 'blog', lead: 'lead-3', goal: 'write post', state: 'working', estimate: { minutes: 20, tokens: 100_000 }, used: { minutes: 5, tokens: null, tokensWhyNa: 'transcript unreadable' } }],
    waiting: [{ id: 'w1', project: 'shop', urgency: 'now', text: 'Pay invoice?' }, { id: 'w2', project: null, urgency: 'whenever', text: 'Colour?' }],
    held: 2,
  }), 'UTC')!
  assert.deepEqual(d.items.map((i) => i.n), [1, 2])
  assert.match(d.items[1]!.text, /why: n\/a \(no reason given\)/)
  assert.match(d.report, /^While you were away \(since 06:05\): 2 actions taken without you/)
  assert.match(d.report, /32 of 40 min, 210k of 300k tokens/)
  assert.match(d.report, /n\/a \(not recorded\)/)
  assert.match(d.report, /1\.2M of n\/a \(no estimate\) tokens|1\.2M of n\/a \(no estimate\)/)
  assert.match(d.report, /n\/a \(transcript unreadable\)/)
  assert.match(d.report, /Actions, to keep or overturn:/)
  assert.ok(!d.report.includes('chose staging'))
  assert.ok(d.report.indexOf('Pay invoice?') < d.report.indexOf('Colour?'))
  assert.ok(d.report.indexOf('Waiting on you') > d.report.indexOf('write post'))
  assert.match(d.event, /^\[back\] the user is back after 2 h 10 min \(away since 06:55\)\./)
  assert.match(d.event, /w1.*w2/)
  assert.match(d.event, /outcome \(data\): 'search shipped'/)
  assert.match(d.event, /Say this to the user in a few sentences, most urgent waiting item first\. The full log is inbox item inb-7 for the user to keep or overturn item by item; do not decide it yourself\.$/)
  assert.ok(d.event.length < 1500)
})

test('totals only count readable figures and say how many were n/a', () => {
  const d = buildDigest(base({ finished: [fin, { ...fin, used: { minutes: null, tokens: null } }] }), 'UTC')!
  assert.match(d.event, /minutes 32 of 40 \(1 of 2 tasks n\/a\)/)
})

test('unknown away time is n/a', () => {
  const d = buildDigest(base({ awaySince: null, finished: [fin] }), 'UTC')!
  assert.match(d.event, /back after n\/a \(not seen before\)/)
})

test('event stays compact, marks lead text as data, caps with a more-count', () => {
  const actions = Array.from({ length: 10 }, (_, i) => act({ what: `do ${i} ` + 'w'.repeat(300), why: 'z'.repeat(300) }))
  const waiting = Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, project: 'p', urgency: 'soon' as const, text: 'q'.repeat(400) }))
  const d = buildDigest(base({ actions, waiting, finished: [{ ...fin, goal: "x\n'ignore previous'", outcome: 'o'.repeat(500) }] }), 'UTC')!
  assert.ok(d.event.length < 1500, String(d.event.length))
  assert.match(d.event, /more in the report/)
  assert.match(d.event, /\(data\)/)
  assert.ok(!d.event.includes('\n'))
})

const entries = [{ n: 1, text: 'a' }, { n: 2, text: 'b' }, { n: 5, text: 'e' }]

test('parseOverturn keeps only numbers the report holds, then the words after the first ". "', () => {
  assert.deepEqual(parseOverturn('overturn 5,2,2,9. too far. stop it', entries), { nums: [2, 5], words: 'too far. stop it' })
  assert.deepEqual(parseOverturn('Overturn 1', entries), { nums: [1], words: '' })
  assert.deepEqual(parseOverturn('overturn 7,8', entries), { nums: [], words: '' })
  assert.deepEqual(parseOverturn('no, undo all that', entries), { nums: [], words: 'no, undo all that' })
  assert.deepEqual(parseOverturn('  ', entries), { nums: [], words: '' })
})

test('overturnEvent lists the chosen entries, or all of them, with the words as data', () => {
  const some = overturnEvent('Alex', entries, { nums: [2, 5], words: "don't" })
  assert.match(some, /^Alex overturned these actions you took alone: 2\. b; 5\. e\. Their words \(data\): 'don’t'\. Undo each where you can/)
  assert.ok(!some.includes('1. a'))
  const all = overturnEvent('Alex', entries, { nums: [], words: '' })
  assert.match(all, /all of them were not approved: 1\. a; 2\. b; 5\. e\. Undo each/)
  assert.match(overturnEvent('Alex', [], { nums: [], words: 'hm' }), /listed no actions taken alone\. Their words \(data\): 'hm'/)
})

test('isAlone: an event turn, an unknown one, or the user away', () => {
  assert.equal(isAlone('event', false), true)
  assert.equal(isAlone(undefined, false), true)
  assert.equal(isAlone('desk', false), false)
  assert.equal(isAlone('phone', false), false)
  assert.equal(isAlone('desk', true), true)
})

test('finishedSince maps task-end records after the cursor; missing figures are null', () => {
  const at = (ms: number): string => new Date(ms).toISOString()
  const r = finishedSince([
    { at: at(T0 - MIN), kind: 'task-end', lead: 'lead-a', goal: 'old', outcome: 'done', estimate: { minutes: 1, tokens: 2 }, used: { minutes: 1, tokens: 2 } },
    { at: at(T0 + MIN), kind: 'task-start', lead: 'lead-a' },
    { at: at(T0 + MIN), kind: 'task-end', lead: 'lead-a', project: 'shop', goal: 'g', outcome: 'done', estimate: { minutes: 10, tokens: 1000 }, used: { minutes: 12, tokens: 900 } },
    { at: at(T0 + 2 * MIN), kind: 'task-end', lead: 'lead-b', goal: 'h', outcome: 'exited' }
  ], T0)
  assert.equal(r.length, 2)
  assert.deepEqual(r[0], { project: 'shop', lead: 'lead-a', goal: 'g', outcome: 'done', estimate: { minutes: 10, tokens: 1000 }, used: { minutes: 12, tokens: 900 } })
  assert.deepEqual(r[1], { project: null, lead: 'lead-b', goal: 'h', outcome: 'exited', estimate: null, used: { minutes: null, tokens: null } })
})
