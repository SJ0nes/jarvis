import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseRequest, clipRequest, parseAnswers, planThumb, wordsAfter } from '../src/main/scorecardWire.ts'
import type { Card, Entry } from '../src/main/scorecard.ts'

test('words after: only the user, about that lead or project, within 12 hours of the end, at most 5 clipped lines', () => {
  const end = Date.parse('2026-11-28T10:00:00Z')
  const card = { lead: 'shop', project: 'Shop', endedAt: end } as Card
  const at = (min: number): string => new Date(end + min * 60_000).toISOString()
  const lines = [
    { at: at(-5), from: 'user', to: 'shop', text: 'before the end' },
    { at: at(5), from: 'user', to: 'director', text: 'the shop page looks right', project: 'Shop' },
    { at: at(6), from: 'user', to: 'shop', text: 'and the button too' },
    { at: at(7), from: 'user', to: 'director', text: 'other project', project: 'Blog' },
    { at: at(8), from: 'director', to: 'shop', text: 'not the user', project: 'Shop' },
    { at: at(9), from: 'user', to: 'front', text: 'a data reply', project: 'Shop', data: true },
    { at: at(13 * 60), from: 'user', to: 'shop', text: 'too late' },
    { at: at(10), from: 'user', to: 'shop', text: 'x'.repeat(900) }
  ]
  const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n{torn'
  const got = wordsAfter(text, card)
  assert.deepEqual(got.slice(0, 2), ['the shop page looks right', 'and the button too'])
  assert.equal(got.length, 3)
  assert.ok(got[2].length < 520 && got[2].endsWith('[clipped]'))
  const many = Array.from({ length: 9 }, (_, i) => JSON.stringify({ at: at(i + 1), from: 'user', to: 'shop', text: `w${i}` })).join('\n')
  assert.equal(wordsAfter(many, card).length, 5)
  assert.deepEqual(wordsAfter(null, card), [])
})

const NOW = 1_800_000_000_000
const words = { text: 'fix the login page', at: NOW - 60_000 }

test('request: a user turn gets the user words, whichever way they came', () => {
  for (const origin of ['desk', 'discord', 'phone'] as const) assert.equal(chooseRequest([{ origin }], words, NOW), 'fix the login page')
})

test('request: an empty queue is a phone turn, n/a with PHONE-TURN, whatever the desk said before', () => {
  assert.match(chooseRequest([], words, NOW), /^n\/a \(PHONE-TURN\): /)
  assert.match(chooseRequest([], null, NOW), /^n\/a \(PHONE-TURN\): /)
})

test('request: a turn folding an event and a user message gets the user words', () => {
  const q = [{ origin: 'event' as const }, { origin: 'desk' as const }]
  assert.match(chooseRequest(q, words, NOW), /^n\/a \(EVENT-TURN\): /)
  assert.equal(chooseRequest(q, words, NOW, 2), 'fix the login page')
})

test('request: an event turn is n/a with EVENT-TURN, even when the user spoke earlier', () => {
  const r = chooseRequest([{ origin: 'event' }], words, NOW)
  assert.match(r, /^n\/a \(EVENT-TURN\): /)
})

test('request: no user words is n/a with NO-USER-WORDS', () => {
  assert.match(chooseRequest([{ origin: 'desk' }], null, NOW), /^n\/a \(NO-USER-WORDS\): /)
  assert.match(chooseRequest([{ origin: 'desk' }], { text: '  ', at: NOW }, NOW), /^n\/a \(NO-USER-WORDS\): /)
})

test('request: old words say how old, long words are clipped', () => {
  assert.match(chooseRequest([{ origin: 'desk' }], { text: 'hello', at: NOW - 90 * 60_000 }, NOW), /^hello \(said 90 min earlier\)$/)
  const long = clipRequest('x'.repeat(5000))
  assert.ok(long.length < 2020 && long.endsWith('[clipped]'))
})

const entry = (taskId: string, lead: string, endedAt: number): Entry =>
  ({ card: { taskId, lead, endedAt, day: '2026-01-01' } as Entry['card'], thumb: null, judged: null })
const entries = [entry('t1', 'alpha', 100), entry('t2', 'beta', 300), entry('t3', 'alpha', 200)]

test('thumb: a task id, a lead name (its latest task) and no name (the latest finished task)', () => {
  assert.equal(planThumb(entries, 't1', true, '', 'voice', NOW).thumb?.taskId, 't1')
  assert.equal(planThumb(entries, 'Alpha', false, 'too slow', 'discord', NOW).thumb?.taskId, 't3')
  const latest = planThumb(entries, '', true, ' good ', 'voice', NOW)
  assert.equal(latest.thumb?.taskId, 't2')
  assert.deepEqual([latest.thumb?.up, latest.thumb?.words, latest.thumb?.via, latest.thumb?.at], [true, 'good', 'voice', NOW])
  assert.equal(planThumb(entries, 't1', true, '', 'voice', NOW).thumb?.words, null)
})

test('thumb: a loose first word that names no task is part of the words and rates the latest; known names still win', () => {
  const p = planThumb(entries, 'nice', true, 'work', 'voice', NOW, true)
  assert.equal(p.thumb?.taskId, 't2')
  assert.equal(p.thumb?.words, 'nice work')
  assert.equal(planThumb(entries, 'Alpha', true, '', 'voice', NOW, true).thumb?.taskId, 't3')
  assert.equal(planThumb(entries, 'nice', true, 'work', 'voice', NOW).thumb, null)
})

test('thumb: an unknown name or an unreadable store gives a plain line and no thumb', () => {
  const unknown = planThumb(entries, 'zeta', true, '', 'voice', NOW)
  assert.equal(unknown.thumb, null)
  assert.equal(unknown.reply, 'There is no finished task called "zeta".')
  assert.equal(planThumb([], '', true, '', 'voice', NOW).reply, 'There is no finished task yet.')
  assert.equal(planThumb('n/a (X): broken', '', true, '', 'voice', NOW).thumb, null)
})

test('answers: bad lines are dropped, an unreadable file is null', () => {
  assert.equal(parseAnswers(null), null)
  const a = parseAnswers(`${JSON.stringify({ at: 'a', lead: 'l', question: 'q', answer: 'y' })}\nnot json\n`)
  assert.equal(a?.length, 1)
})
