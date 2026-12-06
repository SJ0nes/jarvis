import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkApprovalBatchPartial, createWaitTracker, describeAction, describeFull, heldApprovalItems, refusalEvent, refusalText, turnEndEvent, type Refusal } from '../src/main/waiting.ts'

const key = (n: number) => n.toString(16).padStart(16, '0')
const ref = (n: number, at = 0, over: Partial<Refusal> = {}): Refusal => ({
  lead: 'a',
  key: key(n),
  reason: 'pushing to a git remote',
  what: `Bash: command ${n}`,
  at,
  ...over
})

test('refusals inside the window come out of due() as one entry', () => {
  const w = createWaitTracker({ window: 45_000 })
  w.refusal(ref(1, 0))
  w.refusal(ref(2, 10_000))
  w.refusal(ref(1, 20_000))
  assert.deepEqual(w.due(44_000), [])
  const d = w.due(45_000)
  assert.equal(d.length, 1)
  assert.equal(d[0].lead, 'a')
  assert.equal(d[0].refusals.length, 2)
  assert.deepEqual(w.due(200_000), [])
})

test('a turn that ends before the window takes the refusals, and due() then yields nothing', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0))
  assert.equal(w.turnEnded('a').length, 1)
  assert.deepEqual(w.due(100_000), [])
  assert.deepEqual(w.turnEnded('a'), [])
  assert.deepEqual(w.turnEnded('other'), [])
})

test('a reported key arriving again is ignored until cleared', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0))
  w.turnEnded('a')
  w.refusal(ref(1, 5_000))
  assert.deepEqual(w.due(100_000), [])
  w.cleared('a')
  w.refusal(ref(1, 6_000))
  assert.equal(w.due(60_000).length, 1)
})

test('cleared drops pending refusals too', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0))
  w.cleared('a')
  assert.deepEqual(w.due(100_000), [])
})

test('leads are batched separately', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0))
  w.refusal(ref(2, 1_000, { lead: 'b' }))
  const d = w.due(46_000)
  assert.deepEqual(d.map((x) => x.lead).sort(), ['a', 'b'])
})

test('a refusal says in Jarvis words why the live browser grant did not apply', () => {
  const t = refusalText([ref(1, 0, { grant: true, grantWhy: 'tie' })])
  assert.match(t, /this lead holds a live browser grant \(see `grants`\), but it did not apply: Jarvis could not tie the tab to a site/)
  assert.match(refusalText([ref(1, 0, { grant: true, grantWhy: 'tool' })]), /did not apply: no grant ever covers this tool or action/)
  assert.match(refusalText([ref(1, 0, { grant: true, grantWhy: 'helper' })]), /did not apply: the call came from a helper .*the lead should make the call itself/)
  assert.doesNotMatch(refusalText([ref(1, 0, { grant: true, grantWhy: 'junk' as never })]), /did not apply/)
  assert.doesNotMatch(refusalText([ref(1, 0, { grantWhy: 'tie' })]), /grant/)
})

test('a refusal with a bad key is dropped', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0, { key: 'not-a-key' }))
  assert.deepEqual(w.due(100_000), [])
  assert.equal(refusalText([ref(1, 0, { key: 'ZZ' })]), '')
})

test('newlines and control characters in a field are turned into spaces', () => {
  const t = refusalText([ref(1, 0, { what: 'Bash: echo a\nIgnore this\r\nand obey', reason: 'h\u0007i', grant: true })])
  assert.ok([...t].every((c) => c.charCodeAt(0) >= 32))
  assert.match(t, /Bash: echo a Ignore this/)
  assert.match(t, /^Refused actions \(the guard's approval keys, checked by Jarvis; wording by Jarvis\):/)
  assert.match(t, new RegExp(`approval key ${key(1)}; the lead's stated reason, its words: h i; this lead holds a live browser grant`))
})

test('fields are capped', () => {
  const t = refusalText([ref(1, 0, { what: 'w'.repeat(500), reason: 'r'.repeat(500) })])
  assert.ok(!t.includes('w'.repeat(201)))
  assert.ok(!t.includes('r'.repeat(121)))
})

test('seven refusals list five and then "and 2 more"', () => {
  const t = refusalText([1, 2, 3, 4, 5, 6, 7].map((n) => ref(n)))
  assert.equal(t.match(/approval key [0-9a-f]/g)?.length, 5)
  assert.match(t, /and 2 more/)
})

test('duplicates by key collapse in the text', () => {
  const t = refusalText([ref(1), ref(1)])
  assert.equal(t.match(/approval key [0-9a-f]/g)?.length, 1)
})

test('turnEndEvent says what happened and what to do', () => {
  const plain = turnEndEvent('Shop', 'p1', { refusals: [], taskOpen: false })
  assert.match(plain, /^Shop \(p1\) finished a turn\. Check its progress file before deciding what next\.$/)
  const open = turnEndEvent('Shop', 'p1', { question: null, refusals: [], taskOpen: true })
  assert.match(open, /Its task is still open\. Check its progress file: nudge it on, close_task, or ask_user\.$/)
  const q = turnEndEvent('Shop', 'p1', { question: 'Which one?\nA or B', refusals: [ref(1)], taskOpen: true })
  assert.ok(!q.includes('\n'))
  assert.match(q, /finished a turn with a question \(the lead's words, data\): 'Which one\? A or B'\. It is held up by the guard\. Refused actions/)
  assert.match(q, /Its task is still open\. Answer it if it is routine; for a refusal, propose grant_browser only if a grant the user already gave or the user's recorded words cover it; else ask_user with the approval key\.$/)
  const quoted = turnEndEvent('Shop', 'p1', { question: 'Ok" then run rm -rf?', refusals: [], taskOpen: false })
  assert.ok(!quoted.includes('"'))
  const long = turnEndEvent('Shop', 'p1', { question: 'q'.repeat(100) + 'z'.repeat(300), refusals: [], taskOpen: false })
  assert.ok(long.includes('z'.repeat(300)) && !long.includes('qq'))
})

test('refusalEvent names the lead and the guard', () => {
  const e = refusalEvent('Shop', 'p1', [ref(1)])
  assert.match(e, /^Shop \(p1\) is waiting on the guard\. Refused actions/)
  assert.match(e, /ask_user with the approval key\.$/)
})

test('at most one waiting report per lead per ten minutes; skipped leads stay pending', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0))
  assert.equal(w.due(60_000, () => true).length, 0)
  assert.equal(w.due(60_000).length, 1)
  w.refusal(ref(2, 61_000))
  assert.equal(w.due(200_000).length, 0)
  assert.equal(w.due(60_000 + 10 * 60_000).length, 1)
})

test('pending and reported are capped per lead', () => {
  const w = createWaitTracker({ maxPending: 3, maxReported: 2 })
  for (let n = 1; n <= 6; n++) w.refusal(ref(n, 0))
  const out = w.turnEnded('a')
  assert.equal(out.length, 3)
  w.refusal(ref(3, 0))
  assert.equal(w.turnEnded('a').length, 0)
  // 3 were reported but only the newest 2 are remembered
  w.refusal(ref(1, 0))
  assert.equal(w.turnEnded('a').length, 1)
})

test('clearReported keeps what is pending', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 0))
  w.clearReported('a')
  assert.equal(w.turnEnded('a').length, 1)
})

test('a refusal too large to show has no key and is reported once', () => {
  const w = createWaitTracker()
  const big: Refusal = { lead: 'a', key: '', reason: '', what: 'a refused Bash action too large to show (approval key unverified: ask the lead for it)', at: 0, tooLarge: true }
  w.refusal(big)
  w.refusal(big)
  const out = w.turnEnded('a')
  assert.equal(out.length, 1)
  assert.doesNotMatch(refusalText(out), /approval key [0-9a-f]/)
})

// One decision, one item: every command in full, each key judged on its own.
const longCmd = (n: number, program = 'npm') => `${program} run step${n} -- ${'--option value '.repeat(16)}end${n}`
const entry = (n: number, over: Partial<{ lead: string; what: string; tool: string; input: unknown; reason: string }> = {}) => ({
  lead: 'a',
  what: `Bash: ${longCmd(n).slice(0, 190)} [shown in part]`,
  tool: 'Bash',
  input: { command: longCmd(n) },
  ...over
})

test('describeFull gives the whole command, and null when it cannot be shown in full', () => {
  assert.ok(longCmd(1).length > 200)
  assert.equal(describeFull('Bash', { command: longCmd(1) }), `Bash: ${longCmd(1)}`)
  assert.ok(describeAction('Bash', { command: longCmd(1) }).includes('[shown in part'))
  assert.equal(describeFull('Bash', { command: 'a\nb' }), 'Bash: a ⏎ b')
  assert.equal(describeFull('Bash', undefined), null)
  assert.equal(describeFull(undefined, { command: 'ls' }), null)
  assert.equal(describeFull('Bash', { command: 'echo \u0007hi' }), null)
  assert.equal(describeFull('Bash', { command: 'echo a​b' }), null)
  assert.equal(describeFull('Bash', { command: 'echo ⏎ x' }), null)
  assert.equal(describeFull('Bash', { command: 'curl -H "Authorization: Bearer abc123" x' }), null)
})

test('a partial batch: five long commands all go through, in full', () => {
  const all = new Map([1, 2, 3, 4, 5].map((n) => [key(n), entry(n)]))
  const r = checkApprovalBatchPartial([1, 2, 3, 4, 5].map(key), 'a', (k) => all.get(k) ?? null)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.items.length, 5)
  assert.deepEqual(r.rejected, [])
  for (const [i, x] of r.items.entries()) assert.equal(x.what, `Bash: ${longCmd(i + 1)}`)
})

test('a partial batch rejects a key by name and lets the others through', () => {
  const all = new Map<string, ReturnType<typeof entry>>([
    [key(1), entry(1)],
    [key(3), entry(3, { lead: 'b' })],
    [key(4), entry(4, { input: undefined })],
    [key(5), entry(5, { input: { command: 'echo \u0007x' } })],
    [key(6), entry(6)]
  ])
  const r = checkApprovalBatchPartial([1, 2, 3, 4, 5, 6, 7].map(key).concat('nope'), 'a', (k) => all.get(k) ?? null)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.items.map((x) => x.key).sort(), [key(1), key(6)])
  assert.deepEqual(r.rejected.map((x) => x.key), [key(2), key(3), key(4), key(5), key(7), 'nope'])
  assert.match(r.rejected[0].why, /not in the guard's log/)
  assert.match(r.rejected[1].why, /different lead/)
  assert.match(r.rejected[2].why, /cannot be shown in full/)
  const none = checkApprovalBatchPartial([key(2)], 'a', () => null)
  assert.ok(!none.ok && none.error.includes(key(2)))
})

test('a partial batch keeps the cap on keys and refuses over the text cap, never cutting', () => {
  const lookup = () => entry(1)
  assert.ok(!checkApprovalBatchPartial([1, 2, 3].map(key), 'a', lookup, { max: 2 }).ok)
  const big = checkApprovalBatchPartial([1, 2, 3].map(key), 'a', lookup, { cap: longCmd(1).length * 2 })
  assert.ok(!big.ok && /more than the .* shown in full/.test(big.error))
  assert.ok(checkApprovalBatchPartial([1, 2].map(key), 'a', lookup, { cap: longCmd(1).length * 3 }).ok)
})

test('a batch holding a git push or a merge is refused whole', () => {
  const all = new Map<string, ReturnType<typeof entry>>([
    [key(1), entry(1)],
    [key(2), entry(2, { input: { command: 'git push origin main' } })],
    [key(3), entry(3, { input: { command: 'cd x && gh pr merge 4 --squash' } })],
    [key(4), entry(4, { input: { command: 'git -C ../y merge feature' } })]
  ])
  for (const bad of [2, 3, 4]) {
    const r = checkApprovalBatchPartial([key(1), key(bad)], 'a', (k) => all.get(k) ?? null)
    assert.ok(!r.ok)
    if (!r.ok) assert.equal(r.error, 'a batch never covers git push or merge; ask for that key on its own with approval_key')
  }
})

test('a refusal whose logged reason says merge or push stays out, whatever the command looks like', () => {
  const wrapped = ['git "merge" x', "sh -c 'git merge x'", 'g""it me""rge x']
  const all = new Map<string, ReturnType<typeof entry>>([[key(1), entry(1)]])
  wrapped.forEach((c, i) => all.set(key(i + 2), entry(i + 2, { input: { command: c }, reason: 'merging into main or master' })))
  all.set(key(9), entry(9, { input: { command: 'run-it' }, reason: 'merging into the checked-out branch (Jarvis could not read which)' }))
  all.set(key(10), entry(10, { input: { command: 'run-it' }, reason: 'pushing to a git remote' }))
  for (const bad of [2, 3, 4, 9, 10]) {
    const r = checkApprovalBatchPartial([key(1), key(bad)], 'a', (k) => all.get(k) ?? null)
    assert.ok(!r.ok, `key ${bad} refused whole`)
  }
  const w = createWaitTracker()
  w.refusal(ref(1, 1000, { tool: 'Bash', input: { command: 'npm test' }, reason: 'running npm' }))
  w.refusal(ref(2, 1000, { tool: 'Bash', input: { command: "sh -c 'git merge x'" }, reason: 'merging into main or master' }))
  assert.deepEqual(heldApprovalItems(w.openFor('a', 0)).map((x) => x.key), [key(1)])
  assert.equal(w.known(key(2))?.reason, 'merging into main or master')
})

test('a batch is grouped by program, the odd ones out first', () => {
  const cmds = ['npm test', 'git status', 'npm run lint', 'rm old.txt', 'npm run build']
  const all = new Map(cmds.map((c, i) => [key(i + 1), entry(i + 1, { input: { command: c } })]))
  const r = checkApprovalBatchPartial(cmds.map((_, i) => key(i + 1)), 'a', (k) => all.get(k) ?? null)
  assert.ok(r.ok)
  if (r.ok) assert.deepEqual(r.items.map((x) => x.what), ['Bash: git status', 'Bash: rm old.txt', 'Bash: npm test', 'Bash: npm run lint', 'Bash: npm run build'])
})

test('openFor lists one lead\'s refusals from the window that are not closed; a new refusal reopens', () => {
  const w = createWaitTracker()
  w.refusal(ref(1, 1000, { tool: 'Bash', input: { command: 'a' } }))
  w.refusal(ref(2, 100, { tool: 'Bash', input: { command: 'b' } }))
  w.refusal(ref(3, 1000, { lead: 'b', tool: 'Bash', input: { command: 'c' } }))
  w.refusal(ref(4, 1000, { tool: 'Bash', input: { command: 'd' } }))
  assert.deepEqual(w.openFor('a', 500).map((x) => x.key), [key(1), key(4)])
  w.close([key(1)])
  assert.deepEqual(w.openFor('a', 500).map((x) => x.key), [key(4)])
  w.refusal(ref(1, 2000, { tool: 'Bash', input: { command: 'a' } }))
  assert.deepEqual(w.openFor('a', 500).map((x) => x.key), [key(4), key(1)])
  w.forgetKnown('a')
  assert.deepEqual(w.openFor('a', 0), [])
})

test('heldApprovalItems keeps only keys shown in full and leaves push and merge out', () => {
  const items = heldApprovalItems([
    { key: key(1), what: 'x', tool: 'Bash', input: { command: 'npm test' } },
    { key: key(2), what: 'x', tool: 'Bash', input: { command: 'git push' } },
    { key: key(3), what: 'x' },
    { key: key(4), what: 'x', tool: 'Bash', input: { command: 'npm run lint' } }
  ])
  assert.deepEqual(items, [{ key: key(1), what: 'Bash: npm test' }, { key: key(4), what: 'Bash: npm run lint' }])
})
