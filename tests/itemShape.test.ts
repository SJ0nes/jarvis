import { test } from 'node:test'
import assert from 'node:assert/strict'
import { firstSentence, itemShape, type ShapeItem } from '../src/shared/itemShape.ts'

const item = (question: string, extra: Partial<ShapeItem> = {}): ShapeItem => ({ kind: 'question', from: 'q', question, options: [], default: null, project: null, ...extra })
const filler = 'The build for the sample app finished and the notes were written down for later reading. '

test('an old item: general, a plain kind sentence, the question as asked, nothing else', () => {
  assert.deepEqual(itemShape(item('Which colour?')), { project: 'general', what: 'A question for you.', asked: 'Which colour?', recommendation: null, detail: null, inline: false })
  assert.equal(itemShape(item('Which colour?', { project: 'sample' })).project, 'sample')
})

test('what the asker gave wins', () => {
  const s = itemShape(item('Which colour?', { summary: ' The theme needs a colour. ', recommendation: 'Blue.', detail: 'Long story.' }))
  assert.deepEqual([s.what, s.asked, s.recommendation, s.detail], ['The theme needs a colour.', 'Which colour?', 'Blue.', 'Long story.'])
})

test('each kind has its own plain sentence', () => {
  const what = (extra: Partial<ShapeItem>, q = 'Something?'): string => itemShape(item(q, extra)).what
  const all = [
    what({}),
    what({}, 'The list is tidied.'),
    what({ approval: true }),
    what({ approval: true, items: [{ n: 1, text: 'a' }] }),
    what({ kind: 'report' }),
    what({ kind: 'report', overturnable: true }),
    what({ kind: 'report', from: 'brief' }),
    what({ kind: 'report', from: 'posts' }),
    what({ kind: 'report', from: 'brief-missed' }),
    what({ kind: 'report', from: 'brief-rules' }),
    what({ kind: 'default', default: 'd' }),
    what({ kind: 'login', from: 'login' }),
    what({ kind: 'login', from: 'login-expiry' }),
    what({ kind: 'login', from: 'login-resume' })
  ]
  assert.equal(new Set(all).size, all.length)
  for (const w of all) assert.match(w, /^[A-Z][^.?!]*\.$/, w)
})

test('a long question shows its whole question sentences and keeps the full text in detail', () => {
  const long = `${filler.repeat(4)}Should the old export be removed? ${filler}Or kept for a month?`
  const s = itemShape(item(long))
  assert.equal(s.asked, 'Should the old export be removed? Or kept for a month?')
  assert.equal(s.detail, long)
  assert.ok(!s.asked.includes('…'))
})

test('a long text with no question shows its first whole sentences', () => {
  const long = filler.repeat(6).trim()
  const s = itemShape(item(long))
  assert.equal(s.asked, filler.repeat(3).trim())
  assert.equal(s.detail, long)
})

test('never cut mid-sentence: one long sentence is shown whole', () => {
  const one = `Should ${'the very long thing and '.repeat(20)}more be done?`
  assert.deepEqual([itemShape(item(one)).asked, itemShape(item(one)).detail], [one, null])
  const after = `${one} Extra words here.`
  assert.deepEqual([itemShape(item(after)).asked, itemShape(item(after)).detail], [one, after])
})

test('abbreviations and hard-wrapped lines do not split a sentence', () => {
  const q = `Should the tool keep its config, e.g. The old file,\nor drop it?`
  const s = itemShape(item(`${filler.repeat(4)}${q}`))
  assert.equal(s.asked, q)
})

test('given detail is kept alongside the full text of a long question', () => {
  const long = `${filler.repeat(4)}Remove it?`
  assert.equal(itemShape(item(long, { detail: 'More.' })).detail, `More.\n\n${long}`)
})

test('an approval is never shortened and its detail is shown without a click', () => {
  const long = `${filler.repeat(4)}Run it once?`
  const s = itemShape(item(long, { approval: true, detail: 'What runs: x\nWhere: y\nWhat it changes: z' }))
  assert.deepEqual([s.asked, s.detail, s.inline], [long, 'What runs: x\nWhere: y\nWhat it changes: z', true])
})

test('a brief shows its first paragraph, the rest in detail', () => {
  const s = itemShape(item('Morning brief, short version.\n\nOne.\n\nTwo.', { kind: 'report', from: 'brief' }))
  assert.deepEqual([s.asked, s.detail], ['Morning brief, short version.', 'One.\n\nTwo.'])
})

test('firstSentence', () => {
  assert.equal(firstSentence('Done. The rest follows.'), 'Done.')
  assert.equal(firstSentence('Heading\n\nBody. More.'), 'Heading')
  assert.equal(firstSentence('  '), '')
})
