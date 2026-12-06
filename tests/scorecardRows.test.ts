import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clip, finishedRows, latestFor, markLabel, rowOf, thumbsLine, weekLabel } from '../src/renderer/src/scorecardRows.ts'
import type { Entry } from '../src/main/scorecard.ts'

const NA = 'n/a (NOT-RECORDED): no goal was recorded.'
const at = (d: number, h: number, m = 0): number => new Date(2026, 10, d, h, m).getTime()
const entry = (taskId: string, over: Record<string, unknown> = {}, endedAt = at(20, 10, 5)): Entry => ({
  card: {
    taskId, lead: 'lead-alpha', project: 'alpha', startedAt: endedAt - 60000, endedAt, day: '2026-11-20', request: 'r', goal: 'Fix the login page',
    outcome: 'done', model: 'm', effort: 'e', estimate: { tokens: 20000, minutes: 30 }, actual: { tokens: 18500, minutes: 25 },
    helpers: NA, advisorTokens: NA, refusals: 0, waitsOnUser: 0, nudges: 0, retasks: 0, extensions: 0, turnsAfterLastEdit: 0,
    ...over,
  },
  thumb: null,
  judged: null,
})

test('clip leaves short text, cuts long text with an ellipsis, and flattens line breaks', () => {
  assert.equal(clip('short', 10), 'short')
  assert.equal(clip('a\nb   c', 10), 'a b c')
  assert.equal(clip('abcdefghij', 5), 'abcd…')
})

test('a row shows project, goal, end time, outcome, estimate against used', () => {
  const r = rowOf(entry('t1'))
  assert.equal(r.taskId, 't1')
  assert.equal(r.who, 'alpha')
  assert.equal(r.goal, 'Fix the login page')
  assert.equal(r.ended, '20 Nov 10:05')
  assert.equal(r.outcome, 'done')
  assert.equal(r.tokens, 'Tokens: estimated 20k, used 18.5k')
  assert.equal(r.minutes, 'Minutes: estimated 30, used 25')
  assert.equal(r.thumb, null)
  assert.equal(r.judged, null)
})

test('n/a strings are shown as they are and never turned into numbers', () => {
  const r = rowOf(entry('t1', { goal: NA, project: null, estimate: { tokens: NA, minutes: 30 }, actual: { tokens: 'n/a (NO-TRANSCRIPT): none.', minutes: NA } }))
  assert.equal(r.goal, NA)
  assert.equal(r.who, 'lead-alpha')
  assert.equal(r.tokens, `Tokens: estimated ${NA}, used n/a (NO-TRANSCRIPT): none.`)
  assert.equal(r.minutes, `Minutes: estimated 30, used ${NA}`)
})

test('the thumb and the judgement show when given', () => {
  const e = entry('t1')
  e.thumb = { taskId: 't1', at: 1, up: false, words: 'missed the point', via: 'screen' }
  e.judged = { taskId: 't1', at: 2, outcome: 'partly', evidence: 'half the files changed', waste: ['none'], cause: 'c', by: 'code' }
  const r = rowOf(e)
  assert.deepEqual(r.thumb, { up: false, words: 'missed the point' })
  assert.equal(r.judged, 'Judged partly: half the files changed')
})

test('a thumb with no words has empty words', () => {
  const e = entry('t1')
  e.thumb = { taskId: 't1', at: 1, up: true, words: null, via: 'voice' }
  assert.deepEqual(rowOf(e).thumb, { up: true, words: '' })
})

test('finishedRows keeps the last 7 days, newest first', () => {
  const now = at(28, 12)
  const rows = finishedRows([entry('old', {}, at(20, 11)), entry('a', {}, at(22, 9)), entry('b', {}, at(27, 9)), entry('c', {}, at(25, 9))], now)
  assert.ok(typeof rows !== 'string')
  assert.deepEqual(rows.map((r) => r.taskId), ['b', 'c', 'a'])
})

test('finishedRows passes a string through untouched', () => {
  assert.equal(finishedRows('n/a: Jarvis is not running.', at(28, 12)), 'n/a: Jarvis is not running.')
})

test('weekLabel is the day and short month of the Monday', () => {
  assert.equal(weekLabel('2026-11-23'), 'Week of 23 Nov')
  assert.equal(weekLabel('2026-01-05'), 'Week of 5 Jan')
  assert.equal(weekLabel('not a date'), 'Week of not a date')
})

test('markLabel names the mark in words, and worth building counts the current week too', () => {
  assert.equal(markLabel('new', 0), 'New')
  assert.equal(markLabel('repeat', 1), 'Repeat · 1 earlier week')
  assert.equal(markLabel('repeat', 3), 'Repeat · 3 earlier weeks')
  assert.equal(markLabel('worth building', 2), 'Worth building · seen in 3 weeks')
})

test('thumbsLine says the thumbs are the user\'s alone and counts the rows that have one', () => {
  const e = entry('a')
  e.thumb = { taskId: 'a', at: 1, up: true, words: null, via: 'screen' }
  const rows = finishedRows([e, entry('b'), entry('c')], at(25, 12))
  assert.ok(typeof rows !== 'string')
  assert.equal(thumbsLine(rows), 'Thumbs are yours alone: Jarvis never sets one. 1 of 3 have your thumb; the weekly pass reads them.')
  assert.equal(thumbsLine([]), 'Thumbs are yours alone: Jarvis never sets one. 0 of 0 have your thumb; the weekly pass reads them.')
})

test('latestFor picks the lead\'s newest finished task by name or project', () => {
  const list = [entry('a', {}, at(22, 9)), entry('b', {}, at(26, 9)), entry('x', { lead: 'lead-beta', project: 'beta' }, at(27, 9))]
  assert.equal(latestFor(list, { name: 'Alpha', project: 'other' })?.card.taskId, 'b')
  assert.equal(latestFor(list, { name: 'nobody', project: 'beta' })?.card.taskId, 'x')
  assert.equal(latestFor(list, { name: 'nobody', project: 'none' }), null)
  assert.equal(latestFor('n/a: not running', { name: 'alpha', project: 'alpha' }), null)
})
