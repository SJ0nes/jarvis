import { test } from 'node:test'
import assert from 'node:assert/strict'
import { goalTitle } from '../src/main/goalTitle.ts'

test('a plain goal gives its first sentence', () => {
  assert.equal(goalTitle('Add a dark mode toggle to the settings page. Test it first.'), 'Add a dark mode toggle to the settings page.')
})

test('skips a widened-goal opener joined by a semicolon', () => {
  assert.equal(goalTitle('Your goal is widened; keep everything in progress and everything already committed. Goal: tidy the export code.'), 'Goal: tidy the export code.')
})

test('skips "everything committed stays" and strips a "New goal:" prefix', () => {
  assert.equal(goalTitle('Everything committed today stays as it is. New goal: the user is still being logged out.'), 'The user is still being logged out.')
})

test('skips a finished-and-recorded opener', () => {
  assert.equal(goalTitle('The rename task is finished and recorded. New small job, do it quickly. Clear the cache folder.'), 'New small job, do it quickly.')
})

test('skips a finished "New task (...)" opener', () => {
  assert.equal(goalTitle('New task (the export work is finished and stays as committed). Fix the sort order of the list.'), 'Fix the sort order of the list.')
})

test('strips a "New goal from Jarvis (...):" prefix', () => {
  assert.equal(goalTitle('New goal from Jarvis (replaces the last one): Speed up the start screen. Measure first.'), 'Speed up the start screen.')
})

test('skips unchanged-parts and budget lines', () => {
  assert.equal(goalTitle('Parts 1 to 3 are unchanged, exactly as given before. Budget is 40 minutes. Add part 4: a help page.'), 'Add part 4: a help page.')
})

test('falls back to the first sentence when everything is boilerplate', () => {
  assert.equal(goalTitle('Everything committed stays. Keep everything in progress.'), 'Everything committed stays.')
})

test('caps a long title like the old first sentence', () => {
  const t = goalTitle(`Write ${'a very long description '.repeat(10)}done.`)
  assert.ok(t.length <= 141 && t.endsWith('…'))
})

test('empty goal gives an empty title', () => {
  assert.equal(goalTitle(''), '')
})

test('real task sentences that only share words with carry-over notes keep their place', () => {
  assert.equal(goalTitle('Estimate token cost per lead. Add a chart.'), 'Estimate token cost per lead.')
  assert.equal(goalTitle('Fix the task scheduler so changed files are picked up. Add tests.'), 'Fix the task scheduler so changed files are picked up.')
  assert.equal(goalTitle('All tests must pass before anything is committed. Refactor the parser.'), 'All tests must pass before anything is committed.')
  assert.equal(goalTitle('Make the parser return unchanged input for empty strings. Add tests.'), 'Make the parser return unchanged input for empty strings.')
})
