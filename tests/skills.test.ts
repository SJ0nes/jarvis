import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SKILLS, skillRequest } from '../src/renderer/src/skillRequests.ts'
import { classifyTurn } from '../src/renderer/src/turns.ts'

const toDirector = (text: string | null): void => {
  assert.ok(text)
  assert.equal(classifyTurn(text).kind, 'director')
}

test('review item replaces daily review and offers four choices', () => {
  assert.ok(SKILLS.find((s) => s.id === 'review'))
  assert.ok(!SKILLS.some((s) => (s.id as string) === 'daily-review'))
  const review = SKILLS.find((s) => s.id === 'review')
  assert.deepEqual(review?.choices?.map((c) => c.id), ['daily', 'weekly', 'task', 'deep'])
  assert.deepEqual(review?.choices?.filter((c) => c.box).map((c) => c.id), ['task'])
})

test('review choices', () => {
  const daily = skillRequest('review', '', 'daily')
  assert.equal(daily, 'Ask the Director: how did yesterday go? Give me the daily review.')
  toDirector(daily)
  const weekly = skillRequest('review', '', 'weekly')
  assert.equal(weekly, 'Ask the Director: give me the weekly review.')
  toDirector(weekly)
  const deep = skillRequest('review', '', 'deep')
  assert.equal(
    deep,
    'Ask the Director: plan a deep review of the last two days. Tell me what it will cost before starting it, then walk me through what was wasted.'
  )
  toDirector(deep)
})

test('review task debrief validates its box', () => {
  const t = skillRequest('review', '  lead-7 ', 'task')
  assert.equal(t, 'Ask the Director: give me the token debrief for lead-7.')
  toDirector(t)
  assert.equal(skillRequest('review', '', 'task'), null)
  assert.equal(skillRequest('review', '   ', 'task'), null)
  assert.equal(skillRequest('review', 'a\nb', 'task'), null)
  assert.ok(skillRequest('review', 'x'.repeat(80), 'task'))
  assert.equal(skillRequest('review', 'x'.repeat(81), 'task'), null)
})

test('review with no choice is null', () => {
  assert.equal(skillRequest('review'), null)
  assert.equal(skillRequest('review', 'x'), null)
})

test('expected move cleans the ticker and rejects a bad one', () => {
  const t = skillRequest('expected-move', 'nvda')
  assert.equal(t, 'Ask the Director: what is the expected move for NVDA?')
  toDirector(t)
  assert.equal(skillRequest('expected-move', ' $aapl '), 'Ask the Director: what is the expected move for AAPL?')
  assert.equal(skillRequest('expected-move', 'brk.b'), 'Ask the Director: what is the expected move for BRK.B?')
  assert.equal(skillRequest('expected-move', ''), null)
  assert.equal(skillRequest('expected-move', '1abc'), null)
  assert.equal(skillRequest('expected-move', 'two words'), null)
  assert.equal(skillRequest('expected-move', 'ABCDEFGHIJK'), null)
})

test('unattended run', () => {
  const t = skillRequest('unattended')
  assert.equal(t, 'Ask the Director: I want to set up an unattended run. Ask me what it should cover.')
  toDirector(t)
})

test('morning brief', () => {
  const t = skillRequest('morning-brief')
  assert.equal(t, 'Ask the Director: run my morning brief now.')
  toDirector(t)
})

test('research needs a topic of at most 200 characters', () => {
  const t = skillRequest('research', '  solid-state batteries ')
  assert.equal(t, 'Ask the Director: research solid-state batteries.')
  toDirector(t)
  assert.equal(skillRequest('research', ''), null)
  assert.equal(skillRequest('research', '   '), null)
  assert.ok(skillRequest('research', 'x'.repeat(200)))
  assert.equal(skillRequest('research', 'x'.repeat(201)), null)
})

test('every item has a hint, and boxes match the items that need a value', () => {
  for (const s of SKILLS) assert.ok(s.hint.length > 0)
  assert.deepEqual(SKILLS.filter((s) => s.box).map((s) => s.id), ['expected-move', 'research'])
})
