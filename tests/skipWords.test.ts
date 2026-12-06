import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSkip } from '../src/shared/skipWords.ts'

test('a bare next, skip or later is a skip', () => {
  for (const t of ['next', 'Next one.', 'skip', 'Skip it', 'skip this one', 'later', 'ok next', 'move on', 'not now', 'Skip, please']) assert.equal(isSkip(t), true, t)
})

test('words that decide something are not', () => {
  for (const t of ['yes', 'no', 'next week is fine', 'skip the tests and ship', 'later today, yes', 'use the next one']) assert.equal(isSkip(t), false, t)
})
