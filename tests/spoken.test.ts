import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSpokenFiler, similar, spokenQuestion, type SpokenItem } from '../src/main/spoken.ts'

test('multi-paragraph reply: the question is the last paragraph holding a question, context is everything', () => {
  const reply = 'First, the login page rejects good passwords. The lead thinks it is a cache problem.\n\nSecond, the export is slow. The lead wants to add an index, which takes an hour. Should I let it go ahead with the index?\n\nI will check back after lunch.'
  const r = spokenQuestion(reply)!
  assert.equal(r.question, 'Second, the export is slow. The lead wants to add an index, which takes an hour. Should I let it go ahead with the index?')
  assert.equal(r.context, reply)
})
test('a question that says "it" keeps the paragraph that explains it', () => {
  const r = spokenQuestion('The nightly backup failed twice because the disk was full. Do you want me to clear it?')!
  assert.match(r.question, /^The nightly backup failed twice/)
  assert.match(r.question, /clear it\?$/)
})
test('single paragraph is the question and the context; a very short ask is not filed', () => {
  assert.equal(spokenQuestion('Shall I start it?'), null)
  const r = spokenQuestion('Shall I start the database migration tonight or wait for the weekend?')!
  assert.equal(r.question, r.context)
})
test('no question files nothing', () => {
  assert.equal(spokenQuestion('All three builds passed. Nothing needs you.'), null)
})
test('a long paragraph is trimmed at a sentence boundary, keeping the ask', () => {
  const filler = 'The lead looked at the old report and found a long list of things that were done earlier. '.repeat(8)
  const r = spokenQuestion(`${filler}Do you want the short version of the plan or the long one?`)!
  assert.ok(r.question.length <= 400)
  assert.ok(r.question.endsWith('long one?'))
  assert.ok(r.question.startsWith('The lead'))
})
test('context is capped', () => {
  const r = spokenQuestion(`${'Some background sentence goes here. '.repeat(100)}\n\nShould we ship the new release today?`)!
  assert.ok(r.context.length <= 1500)
})

test('similar: two rewordings of the same question', () => {
  assert.equal(similar('Should I close the captions bug as done, or send three clips to check?', 'Do you want to close the captions bug as done or send clips to check?'), true)
})
test('similar: one contains the other', () => {
  assert.equal(similar('Close it?', 'I would close it. Close it?'), true)
})
test('similar: different questions in the same project', () => {
  assert.equal(similar('Should I close the captions bug as done?', 'Which colour should the new settings button be?'), false)
})

const item = (q: string): SpokenItem => ({ project: 'Alpha', question: q, context: q })
function setup() {
  let t = 0
  const filed: string[] = []
  const answered: { q: string; a: string }[] = []
  const f = createSpokenFiler({ now: () => t, fileItem: (i) => filed.push(i.question), recordAnswered: (i, a) => answered.push({ q: i.question, a }) })
  return { f, filed, answered, at: (ms: number) => (t = ms) }
}
test('filer: filed after 2 minutes of silence, not before', () => {
  const s = setup()
  s.f.asked('director', item('one'))
  s.f.tick(119_000)
  assert.deepEqual(s.filed, [])
  s.f.tick(120_000)
  assert.deepEqual(s.filed, ['one'])
  s.f.tick(500_000)
  assert.deepEqual(s.filed, ['one'])
})
test('filer: the user speaking to that session records it as answered and files nothing', () => {
  const s = setup()
  s.f.asked('director', item('one'))
  s.f.userSpoke('director', 'x'.repeat(400))
  s.f.tick(500_000)
  assert.deepEqual(s.filed, [])
  assert.equal(s.answered[0]!.a.length, 300)
})
test('filer: speaking to another session does not answer it', () => {
  const s = setup()
  s.f.asked('director', item('one'))
  s.f.userSpoke('front', 'hello')
  s.f.tick(500_000)
  assert.deepEqual(s.filed, ['one'])
})
test('filer: a newer question replaces the held one and restarts the wait', () => {
  const s = setup()
  s.f.asked('director', item('Should I close the captions bug as done?'))
  s.at(60_000)
  s.f.asked('director', item('Do you want me to close the captions bug as done?'))
  s.f.tick(150_000)
  assert.deepEqual(s.filed, [])
  s.f.tick(180_000)
  assert.deepEqual(s.filed, ['Do you want me to close the captions bug as done?'])
})
test('filer: a different question files the one it replaces', () => {
  const s = setup()
  s.f.asked('director', item('Should I close the captions bug as done?'))
  s.f.asked('director', item('Which colour should the new settings button be?'))
  assert.deepEqual(s.filed, ['Should I close the captions bug as done?'])
  s.f.tick(500_000)
  assert.deepEqual(s.filed, ['Should I close the captions bug as done?', 'Which colour should the new settings button be?'])
})
test('filer: answering calls the answered callback, and not when nothing is held', () => {
  const seen: string[] = []
  const f = createSpokenFiler({ now: () => 0, fileItem: () => {}, recordAnswered: () => {}, answered: (i) => seen.push(i.question) })
  f.userSpoke('jarvis', 'hello')
  f.asked('jarvis', item('one'))
  f.userSpoke('jarvis', 'yes')
  assert.deepEqual(seen, ['one'])
})

test('filer: flush files every held item now, once', () => {
  const s = setup()
  s.f.asked('director', item('one'))
  s.f.asked('lead-alpha', item('two'))
  s.f.flush()
  assert.deepEqual(s.filed.sort(), ['one', 'two'])
  s.f.flush()
  s.f.tick(999_999)
  assert.equal(s.filed.length, 2)
})
