import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addReport, createLeadHolds, mayNeedUser, migrateInbox, needItem, reportsFor, type Held, type StoredReport } from '../src/main/leadTurns.ts'
import { approvalWording, clearedByTalk, commentEvent, frontHandoff, spokenProject } from '../src/main/inboxText.ts'
import { approvesGuarded, decisionWords, onlyUserMayApprove } from '../src/main/delivery.ts'
import { createSpokenFiler } from '../src/main/spoken.ts'

test('a question that is not on the last line is caught, short ones too', () => {
  assert.match(mayNeedUser('Should I drop the old settings table?\n\nTests pass and the rest is done.')!.asked, /drop the old settings table/)
  assert.match(mayNeedUser('All built. Shall I push? Notes are updated.')!.asked, /Shall I push\?/)
  assert.match(mayNeedUser('The release is ready. I need your approval before publishing.')!.asked, /need your approval/)
  assert.match(mayNeedUser('I am waiting on you for the key.')!.asked, /waiting on you/)
  assert.equal(mayNeedUser('Built it and the tests pass.'), null)
  assert.equal(mayNeedUser('All done and tested. Let me know if you want anything else.'), null)
  assert.match(mayNeedUser('Two designs are ready. Let me know which to build.')!.asked, /which to build/)
  for (const w of ['which', 'whether', 'if']) assert.match(mayNeedUser(`Both are ready. Tell me ${w} to carry on.`)!.asked, /Tell me/)
  assert.deepEqual(mayNeedUser('Done.', [{ what: 'Bash: git push' }])!.refused, ['Bash: git push'])
})

test('a held need is worded by Jarvis', () => {
  assert.equal(needItem('Shop', { asked: 'Which one?', refused: [] }, 'r').summary, 'The Shop lead is waiting on an answer.')
  const guard = needItem('Shop', { asked: '', refused: ['Bash: git push'] }, 'full')
  assert.equal(guard.summary, 'The Shop lead was stopped by the guard.')
  assert.match(guard.question, /git push/)
  assert.equal(guard.detail, 'full')
})

const holds = () => {
  const filed: string[] = []
  let t = 0
  const h = createLeadHolds({ now: () => t, file: (x) => filed.push(x.need.asked) })
  const put = (asked: string, lead = 'lead-shop'): void => h.put({ lead, project: 'Shop', need: { asked, refused: [] }, reply: asked } as Held)
  return { h, put, filed, at: (n: number) => (t = n) }
}

test('holds: filed after 10 minutes, not before; cleared ones never', () => {
  const s = holds()
  s.put('Which colour should the button be?')
  s.h.tick(599_999)
  assert.deepEqual(s.filed, [])
  s.h.tick(600_000)
  assert.equal(s.filed.length, 1)
  s.put('Another thing entirely, shall we?')
  s.h.clearQuestion('shop', 'Another thing entirely, shall we?')
  s.h.flush()
  assert.equal(s.filed.length, 1)
})

test('holds: only the part the Director dealt with is cleared', () => {
  const filed: Held[] = []
  const h = createLeadHolds({ now: () => 0, file: (x) => filed.push(x) })
  const held = (asked: string, keys: string[]): Held => ({ lead: 'lead-shop', project: 'Shop', reply: asked, refusals: keys.map((k) => ({ key: k, what: `run ${k}` })), need: { asked, refused: keys.map((k) => `run ${k}`) } })
  const left = (): unknown => {
    h.flush()
    return filed.splice(0).map((x) => [x.need.asked, x.need.refused])
  }
  const q = 'Should Alex get the blue theme?'
  h.put(held(q, ['a', 'b']))
  h.clearRefusals('lead-shop', ['a'])
  assert.deepEqual(left(), [[q, ['run b']]])
  h.put(held(q, ['a']))
  h.clearRefusals('lead-shop', ['a'])
  assert.deepEqual(left(), [[q, []]])
  h.put(held(q, []))
  h.clearQuestion('Shop', 'Which day should the release go out?')
  assert.deepEqual(left(), [[q, []]])
  h.put(held(q, ['a']))
  h.clearQuestion('shop', q)
  assert.deepEqual(left(), [['', ['run a']]])
  h.put(held('', ['a']))
  h.clearRefusals('lead-shop', ['a'])
  assert.deepEqual(left(), [])
})

test('holds: closing a task drops a plain question, files a refusal or a wait for approval', () => {
  const s = holds()
  s.put('Which colour should the button be?')
  s.h.close('lead-shop')
  s.h.flush()
  assert.deepEqual(s.filed, [])
  s.put('I need your approval before publishing.')
  s.h.close('lead-shop')
  assert.equal(s.filed.length, 1)
  s.h.put({ lead: 'lead-shop', project: 'Shop', reply: '', need: { asked: '', refused: ['Bash: git push'] } })
  s.h.close('lead-shop')
  assert.equal(s.filed.length, 2)
})

test('holds: the same ask replaces, a different one files the old, release and flush file', () => {
  const s = holds()
  s.put('Should I close the captions bug as done?')
  s.put('Do you want me to close the captions bug as done?')
  assert.deepEqual(s.filed, [])
  s.put('Which database should the importer write to?')
  assert.equal(s.filed.length, 1)
  s.h.release('lead-shop')
  s.put('x?', 'lead-blog')
  s.h.flush()
  assert.equal(s.filed.length, 3)
})

test('reports: last five per project, newest first', () => {
  let list: StoredReport[] = []
  for (let i = 1; i <= 7; i++) list = addReport(list, { at: i, project: 'Shop', lead: 'lead-shop', text: `t${i}` })
  list = addReport(list, { at: 8, project: 'Blog', lead: 'lead-blog', text: 'b' })
  list = addReport(list, { at: 9, project: 'Blog', lead: 'lead-blog', text: 'b' })
  assert.deepEqual(reportsFor(list, 'Shop').map((r) => r.text), ['t7', 't6', 't5', 't4', 't3'])
  assert.equal(reportsFor(list, 'Blog').length, 1)
})

test('migration moves lead reports out and keeps asks as questions', () => {
  const base = { kind: 'report', project: 'Shop', askedAt: 1, options: ['Approve', 'Reject'] }
  const { inbox, reports } = migrateInbox([
    { ...base, id: 'q1', from: 'lead-shop', question: 'All done and tested.' },
    { ...base, id: 'q2', from: 'lead-shop', question: 'Done. Should I publish the page now?' },
    { ...base, id: 'q3', from: 'brief', question: 'Morning?' }
  ])
  assert.equal(reports.length, 2)
  assert.deepEqual(inbox.map((q) => [q.id, q.kind]), [['q2', 'question'], ['q3', 'report']])
  assert.deepEqual(inbox[0]!.options, [])
})

test('spoken project: one named, never a fallback', () => {
  const names = ['Shop', 'Blog']
  assert.equal(spokenProject('Shall I ship the Shop?', 'Blog is fine. Shall I ship the Shop?', names), 'Shop')
  assert.equal(spokenProject('Shall I ship it?', 'The Blog is ready. Shall I ship it?', names), 'Blog')
  assert.equal(spokenProject('Shall I ship it?', 'Shop and Blog are ready. Shall I ship it?', names), null)
  assert.equal(spokenProject('Shall I ship it?', 'Ready. Shall I ship it?', names), null)
})

test('front handoff carries a recent question as data', () => {
  const o = { user: 'Alex', request: 'Yes', names: ['Shop'], now: 1000 }
  const m = frontHandoff({ ...o, asked: { reply: 'The Shop page is ready. Shall I "publish" it?', at: 0 } })
  assert.match(m, /^\[From the front voice\] Alex asked: Yes \(/)
  assert.match(m, /not Alex's/)
  assert.match(m, /'publish'/)
  assert.match(m, /Project: Shop\./)
  assert.match(frontHandoff({ ...o, asked: { reply: 'Shall I go on?', at: 0 } }), /Project: none\./)
  assert.equal(frontHandoff({ ...o, now: 400_000, asked: { reply: 'Shall I?', at: 0 } }), '[From the front voice] Alex asked: Yes')
})

test('talk never clears a guarded item or a lead item', () => {
  const item = { project: 'Shop', question: 'Shall I publish the page?' }
  const q = { kind: 'question', from: 'Director', ...item }
  assert.equal(clearedByTalk(q, item), true)
  for (const g of [{ approvalKey: 'k' }, { approvalKeys: ['k'] }, { grant: {} }, { from: 'lead-shop' }]) assert.equal(clearedByTalk({ ...q, ...g }, item), false)
})

test('a skip word keeps the spoken question held', () => {
  const seen: string[] = []
  const f = createSpokenFiler({ now: () => 0, fileItem: () => seen.push('filed'), recordAnswered: () => seen.push('recorded'), answered: () => seen.push('answered') })
  f.asked('jarvis', { project: 'Shop', question: 'q', context: 'c' })
  f.userSpoke('jarvis', 'next')
  assert.deepEqual(seen, [])
  assert.equal(f.has('jarvis'), true)
})

test('skip words never decide; explicit buttons drop them', () => {
  assert.equal(decisionWords('question', 'answer', 'skip', []).skip, true)
  assert.equal(decisionWords('question', 'approve', 'later', ['Yes']).skip, true)
  assert.equal(decisionWords('question', 'answer', 'Later', ['Now', 'Later']).skip, false)
  assert.equal(decisionWords('report', 'answer', 'next', []).skip, true)
  assert.deepEqual(decisionWords('report', 'approve', 'next', [], true), { skip: false, comment: '' })
  for (const [kind, d] of [['report', 'approve'], ['default', 'ok']] as const) assert.equal(decisionWords(kind, d, 'next', []).skip, true, kind)
  assert.deepEqual(decisionWords('default', 'ok', 'fine by me', []), { skip: false, comment: 'fine by me' })
  assert.match(commentEvent('Alex', { id: 'q2', from: 'lead-shop', kind: 'default' }, 'ok', 'fine'), /applied default item q2/)
})

test('only the user, with a bare yes, approves a guarded item', () => {
  const q = { approvalKey: '0123456789abcdef' }
  assert.equal(onlyUserMayApprove(q, false, 'approve'), true)
  assert.equal(approvesGuarded(q, 'Yes', true), true)
  assert.equal(approvesGuarded(q, 'Yes', false), false)
  for (const t of ['Yes, but only X', 'next', 'No']) assert.equal(approvesGuarded(q, t, true), false)
})

test('approval wording says what runs', () => {
  const w = approvalWording({ project: 'Shop', folder: 'D:/work/shop', what: 'Bash: git push', category: 'pushing', note: 'routine' })
  assert.equal(w.summary, 'The Shop lead was stopped by the guard.')
  assert.equal(w.question, 'Allow this one action to run once?')
  assert.equal(w.detail, "What runs: Bash: git push\nWhere: Shop (D:/work/shop)\nWhat it changes: pushing\nMy note: routine")
  assert.match(approvalWording({ project: 'Shop', folder: null, what: 'Bash: x', category: null, note: 'n' }).detail, /What it changes: n\/a/)
})

test('a post comment event holds no post text', () => {
  const m = commentEvent('Alex', { id: 'q1', from: 'posts' }, 'approve', "don't send these")
  assert.match(m, /post alert item q1/)
  assert.match(m, /don’t send these/)
})
