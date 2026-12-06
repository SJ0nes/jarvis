import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boxHint, buttonsFor, chipLabel, enterFor, isNote, overturnComment, ASK_APPROVAL, NOTED,SKIPPED, YOUR_CALL, type ButtonItem } from '../src/shared/inboxButtons.ts'
import { grantsApproval } from '../src/main/delivery.ts'

const q = (question: string, extra: Partial<ButtonItem> = {}): ButtonItem => ({ kind: 'question', from: 'q', question, options: [], default: null, ...extra })
const labels = (i: ButtonItem): string[] => buttonsFor(i).map((b) => b.label)

test('options become the buttons, first is primary', () => {
  const b = buttonsFor(q('Which one?', { options: ['A', 'B'] }))
  assert.deepEqual(b.map((x) => [x.label, x.primary, x.comment]), [['A', true, 'A'], ['B', false, 'B']])
})
test('yes/no shapes', () => {
  assert.deepEqual(labels(q('Want me to fix the list?')), ['Yes', 'No'])
  assert.deepEqual(labels(q('Is it fine to leave it?')), ['Yes', 'No'])
  assert.deepEqual(labels(q("Nova's build is unblocked; do you want me to start it?")), ['Yes', 'No'])
  assert.deepEqual(labels(q('It is done. Ok to merge?')), ['Yes', 'No'])
})
test('not yes/no: do what you recommend', () => {
  for (const t of ['Close it, or do you want the feature?', 'Do you want it that way, or the swap now?', 'What should we call it?', 'Shall I carry on? Tell me which list.']) {
    const b = buttonsFor(q(t))
    assert.deepEqual(b.map((x) => x.label), ['Do what you recommend'], t)
    assert.equal(b[0].comment, YOUR_CALL)
  }
})
test('a login item has one Log in button that opens the panel and records nothing', () => {
  const i: ButtonItem = { kind: 'login', from: 'login', question: 'The Claude login has stopped working. Press "Log in" on the desk.', options: ['login'], default: null }
  assert.deepEqual(buttonsFor(i), [{ label: 'Log in', primary: true, open: 'login' }])
  // Words in the box are never sent with it, by the button or by Enter.
  assert.deepEqual(buttonsFor(i, [], 'later today'), [{ label: 'Log in', primary: true, open: 'login' }])
  assert.equal(enterFor(i, [], 'yes'), null)
  assert.equal(boxHint(i, 'thanks'), null)
  assert.equal(chipLabel(i), 'Claude login')
})
test('the offer to resume stopped leads has Resume and Not now, and a skip word presses neither', () => {
  const i: ButtonItem = { kind: 'login', from: 'login-resume', question: 'Resume the leads the outage stopped: A lead?', options: ['Resume', 'Not now'], default: null }
  assert.deepEqual(buttonsFor(i), [
    { label: 'Resume', primary: true, decision: 'answer', comment: 'Resume' },
    { label: 'Not now', primary: false, decision: 'answer', comment: 'Not now' }
  ])
  assert.ok(buttonsFor(i, [], 'later').every((b) => b.skip && !b.decision))
  assert.equal(enterFor(i, [], 'yes'), null)
})
test('a default keeps Use default', () => {
  const b = buttonsFor(q('What should we call it?', { default: 'Orbit' }))
  assert.deepEqual(b.map((x) => x.label), ['Do what you recommend', 'Use default'])
  assert.equal(b[1].comment, 'Orbit')
  assert.equal(b[1].isDefault, true)
})
test('reports, briefs and applied defaults', () => {
  const r = (from: string): ButtonItem => ({ kind: 'report', from, question: 'x', options: [], default: null })
  assert.deepEqual(buttonsFor(r('lead1')).map((b) => [b.label, b.primary, b.decision]), [['Approve report', true, 'approve'], ['Reject', false, 'reject']])
  assert.deepEqual(labels(r('Director')), ['Approve report', 'Reject'])
  assert.deepEqual(buttonsFor(r('brief')).map((b) => [b.label, b.decision]), [['Mark read', 'approve']])
  assert.deepEqual(buttonsFor(r('posts')).map((b) => [b.label, b.decision]), [['Mark read', 'approve']])
  assert.deepEqual(buttonsFor(r('brief-rules')).map((b) => [b.label, b.primary, b.decision]), [['Use new rules', true, 'approve'], ['Keep current rules', false, 'reject']])
  assert.deepEqual(labels(r('brief-missed')), ['Run it now', 'Skip today'])
  assert.deepEqual(buttonsFor(r('run')).map((b) => [b.label, b.decision]), [['Mark read', 'approve']])
  assert.equal(boxHint(r('run'), 'thanks'), boxHint(r('brief'), 'thanks'))
  assert.deepEqual(labels({ kind: 'default', from: 'q', question: 'x', options: [], default: 'd' }), ['OK'])
})

// The same pattern as YES in src/main/core.ts, which grants an approval key on a matching answer.
const YES_WORD = /^(y|yes|yeah|yep|ok|okay|go|approve|approved|do it|push it|sure)\b/i

test('neither "do what you recommend" nor "noted" reads as a yes, so neither can grant a guard approval', () => {
  for (const c of [YOUR_CALL, NOTED, ASK_APPROVAL]) {
    assert.doesNotMatch(c, YES_WORD)
    assert.equal(grantsApproval(c), false)
  }
})

// Whatever the labels say, the record is a plain Yes / No: grantsApproval depends on it.
const approvalLabels = (i: ButtonItem): string[] => {
  const b = buttonsFor(i)
  assert.deepEqual(b.map((x) => [x.comment, x.decision, x.primary]), [['Yes', 'answer', true], ['No', 'answer', false]])
  assert.deepEqual(b.map((x) => grantsApproval(x.comment!)), [true, false])
  return b.map((x) => x.label)
}

test('a single approval names the action, never "do what you recommend"', () => {
  for (const t of ['The guard stopped a push to the remote. Run it once?', 'Which remote, the first or the second?', 'The guard stopped a push.'])
    assert.deepEqual(approvalLabels(q(t, { approval: true })), ['Yes, allow it', 'No, refuse'], t)
})

test("an approval's own options are never its labels: a plain Yes grants the action in full", () => {
  for (const options of [['Yes, but only a dry run', 'No'], ['Yes, push it', 'Deny'], ['Allow read-only', 'Reject'], ['Push it']]) {
    assert.deepEqual(approvalLabels(q('Run it once?', { approval: true, options })), ['Yes, allow it', 'No, refuse'], options.join())
    assert.deepEqual(approvalLabels(q('Run these once?', { approval: true, options, items: [{ n: 1, text: 'a' }] })), ['Yes, allow these', 'No, refuse'], options.join())
  }
})

test('an approval never offers a default, so no other text can answer it', () => {
  assert.deepEqual(approvalLabels(q('Run it once?', { approval: true, default: 'push it' })), ['Yes, allow it', 'No, refuse'])
})

test('approvalChoices: one button per choice with an empty box, each recording its exact label; text keeps the single refusal', () => {
  const choices = ['Merge it and remove the worktree', 'Merge it and keep the worktree', 'Do not merge']
  const item = q('Merge this branch?', { approval: true, approvalChoices: choices })
  const b = buttonsFor(item)
  assert.deepEqual(b.map((x) => [x.label, x.comment, x.decision, x.primary]), choices.map((c, i) => [c, c, 'answer', i === choices.length - 1]))
  assert.deepEqual(buttonsFor(item, [], '   ').map((x) => x.label), choices)
  assert.deepEqual(buttonsFor(item, [], 'not yet').map((x) => [x.label, x.comment, x.primary]), [['Refuse, with comment', 'No. not yet', true]])
  assert.deepEqual(buttonsFor(q('Run it once?', { approval: true, approvalChoices: [] })).map((x) => x.label), ['Yes, allow it', 'No, refuse'])
})

test('a batch approval says "these"', () => {
  assert.deepEqual(approvalLabels(q('Run these once?', { approval: true, items: [{ n: 1, text: 'a' }, { n: 2, text: 'b' }] })), ['Yes, allow these', 'No, refuse'])
})

const NOTE = 'Waiting on a brainstorm with you before anything is built: the shape is not settled. Say "let\'s do the brainstorm" when you want it.'

test('a note that asks nothing only gets "Got it"', () => {
  for (const options of [[], ['OK'], ['ok'], ['Yes'], ['Read'], ['Noted.']]) {
    const i = q(NOTE, { options })
    assert.equal(isNote(i), true, options.join())
    assert.deepEqual(buttonsFor(i).map((b) => [b.label, b.primary, b.decision, b.comment]), [['Got it', true, 'answer', NOTED]], options.join())
  }
  assert.equal(NOTED, 'Noted. This only acknowledges the note: do not act on it or start anything.')
})

test('what is not a note', () => {
  const asks: ButtonItem[] = [
    q('Seen it? Details below.', { options: ['OK'] }),
    q('Pick one.', { options: ['A', 'B'] }),
    q('Say when.', { options: ['Yes, start it'] }),
    q('The guard stopped a push.', { approval: true }),
    { kind: 'report', from: 'q', question: NOTE, options: [], default: null },
    { kind: 'default', from: 'q', question: NOTE, options: [], default: 'd' }
  ]
  for (const i of asks) assert.equal(isNote(i), false, i.question)
  assert.deepEqual(labels(asks[0]), ['OK'])
  assert.deepEqual(labels(asks[2]), ['Yes, start it'])
})

test('overturnComment: ascending numbers, optional words', () => {
  assert.equal(overturnComment([5, 2], ''), 'overturn 2,5')
  assert.equal(overturnComment([3], 'too risky'), 'overturn 3. too risky')
  assert.equal(overturnComment([2, 2, 1], '  '), 'overturn 1,2')
})

test('an away report: Keep all until something is ticked, then Overturn N', () => {
  const r: ButtonItem = { kind: 'report', from: 'director', question: 'x', options: [], default: null, overturnable: true }
  const keep = buttonsFor(r)
  assert.deepEqual(keep.map((b) => [b.label, b.primary, b.decision, b.comment]), [['Keep all', true, 'approve', '']])
  assert.equal(buttonsFor(r, [], 'fine')[0].comment, 'fine')
  const o = buttonsFor(r, [5, 2], 'no')
  assert.deepEqual(o.map((b) => [b.label, b.primary, b.decision, b.comment]), [['Overturn 2', true, 'reject', 'overturn 2,5. no']])
})

test('the chip matches the buttons', () => {
  const r = (from: string): ButtonItem => ({ kind: 'report', from, question: 'x', options: [], default: null })
  for (const from of ['brief', 'posts']) assert.equal(chipLabel(r(from)), 'Update', from)
  for (const from of ['lead1', 'Director', 'brief-rules', 'brief-missed']) assert.equal(chipLabel(r(from)), 'To approve', from)
  assert.equal(chipLabel({ ...r('director'), overturnable: true }), 'To approve')
  assert.equal(chipLabel(q(NOTE)), 'Note')
  assert.equal(chipLabel(q('Run it?')), 'Question')
  assert.equal(chipLabel({ ...r('q'), kind: 'default' }), 'Default applied')
})

test('an item with a default is never a note', () => {
  const i = q('The list is tidied.', { default: 'Leave it' })
  assert.equal(isNote(i), false)
  assert.equal(chipLabel(i), 'Question')
  assert.deepEqual(labels(i), ['Do what you recommend', 'Use default'])
})
test('a spoken question is answerable, never "Got it"', () => {
  assert.deepEqual(labels(q('Want me to start the build now?', { from: 'Director' })), ['Yes', 'No'])
  assert.deepEqual(labels(q('Which should go first? Both are ready.', { from: 'Director' })), ['Do what you recommend'])
})

// The comment box.
const approvals: ButtonItem[] = [
  q('Run it once?', { approval: true }),
  q('Run these once?', { approval: true, items: [{ n: 1, text: 'a' }] }),
  q('Run it once?', { approval: true, options: ['Yes, push it', 'Deny'] }),
  q('Run it once?', { approval: true, default: 'yes' })
]
const YESES = ['yes', 'ok go ahead.', 'y', 'approved once', ' sure! ', 'Yes.', 'go ahead', 'do it', 'push it.', 'only the dry run']

test('an approval with any text in the box offers nothing that grants', () => {
  for (const item of approvals)
    for (const comment of YESES) {
      const b = buttonsFor(item, [], comment)
      assert.deepEqual(b.map((x) => x.label), ['Refuse, with comment'], comment)
      assert.deepEqual(b.map((x) => x.comment), [`No. ${comment.trim()}`])
      for (const x of b) assert.equal(grantsApproval(x.comment!), false, x.comment!)
      assert.deepEqual(enterFor(item, [], comment), b[0])
      assert.match(boxHint(item, comment)!, /cannot narrow what runs/)
    }
})

test('an item filed from a held turn is never a note', () => {
  assert.deepEqual(labels(q('The Shop lead needs your approval.', { held: 'question' })), ['Do what you recommend'])
  const r = q('The guard refused: Bash: ok to push?', { held: 'refusal' })
  assert.deepEqual(buttonsFor(r).map((b) => [b.label, b.comment]), [['Ask me to approve it', ASK_APPROVAL]])
  assert.deepEqual(buttonsFor(r, [], 'why').map((b) => b.comment), [`${ASK_APPROVAL} why`, 'why'])
})

test('an approval with an empty box is as before, and Enter does nothing', () => {
  for (const item of approvals) {
    assert.deepEqual(buttonsFor(item, [], '  \n').map((b) => b.comment), ['Yes', 'No'])
    assert.equal(enterFor(item, [], ''), null)
    assert.equal(boxHint(item, ''), null)
  }
})

test('a bare skip word sends nothing, and never brings the Yes back', () => {
  const items: ButtonItem[] = [...approvals, q('Which?', { options: ['A'] }), { kind: 'report', from: 'x', question: 'x', options: [], default: null }, { kind: 'default', from: 'q', question: 'x', options: [], default: 'd' }]
  for (const item of items)
    for (const word of ['next', 'skip', ' Later. ']) {
      for (const b of buttonsFor(item, [], word)) assert.deepEqual([b.decision, b.comment, b.skip], [undefined, undefined, true], b.label)
      assert.equal(enterFor(item, [], word)?.skip, true)
      assert.equal(boxHint(item, word), SKIPPED)
    }
  assert.deepEqual(buttonsFor(approvals[0], [], 'skip').map((b) => b.label), ['Refuse, with comment'])
  assert.equal(SKIPPED, 'That leaves it here; nothing was sent.')
})

const sent = (item: ButtonItem, comment: string): unknown[] => buttonsFor(item, [], comment).map((b) => [b.label, b.decision, b.comment])

test('options, yes/no, recommend and default carry the comment, and Send comment sends it', () => {
  assert.deepEqual(sent(q('Which?', { options: ['A', 'B.'] }), ' but slowly '), [
    ['A', 'answer', 'A. but slowly'],
    ['B.', 'answer', 'B. but slowly'],
    ['Send comment', 'answer', 'but slowly']
  ])
  assert.deepEqual(sent(q('Is it fine?'), 'mostly')[0], ['Yes', 'answer', 'Yes. mostly'])
  assert.deepEqual(sent(q('What name?', { default: 'Orbit' }), 'short'), [
    ['Do what you recommend', 'answer', `${YOUR_CALL} short`],
    ['Send comment', 'answer', 'short'],
    ['Use default', 'answer', 'Orbit. short']
  ])
  assert.deepEqual(sent(q(NOTE), 'thanks'), [['Got it', 'answer', 'thanks'], ['Send comment', 'answer', 'thanks']])
  assert.equal(enterFor(q('What name?'), [], 'Nova')?.comment, 'Nova')
  assert.equal(enterFor(q('What name?'), [], ''), null)
})

test('a report carries the comment on both buttons, and Enter never decides one', () => {
  for (const from of ['lead1', 'brief-missed', 'brief-rules', 'brief']) {
    const item: ButtonItem = { kind: 'report', from, question: 'x', options: [], default: null }
    for (const b of buttonsFor(item, [], 'why')) assert.equal(b.comment, 'why', from)
    assert.equal(enterFor(item, [], 'why'), null, from)
  }
})

test('the hint says where a comment goes', () => {
  const r = (from: string): ButtonItem => ({ kind: 'report', from, question: 'x', options: [], default: null })
  assert.match(boxHint(r('posts'), 'hi')!, /Director\. The post’s text is not sent/)
  assert.match(boxHint(r('brief'), 'hi')!, /to the Director/)
  assert.match(boxHint(r('lead1'), 'hi')!, /button/)
})

test('an applied default: Send change or OK with a comment, OK without', () => {
  const item: ButtonItem = { kind: 'default', from: 'q', question: 'x', options: [], default: 'd' }
  assert.deepEqual(sent(item, 'use e'), [['Send change', 'answer', 'use e'], ['OK', 'ok', 'use e']])
  assert.equal(enterFor(item, [], 'use e'), null)
  assert.match(boxHint(item, 'use e')!, /Send change replaces.*OK keeps/)
  assert.deepEqual(buttonsFor(item).map((b) => [b.label, b.decision]), [['OK', 'ok']])
})

test('Enter never decides the away report', () => {
  const r: ButtonItem = { kind: 'report', from: 'director', question: 'x', options: [], default: null, overturnable: true }
  assert.equal(enterFor(r, [], 'fine'), null)
  assert.equal(enterFor(r, [2], ''), null)
  assert.equal(enterFor(r, [2], 'no'), null)
})
