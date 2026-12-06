import { test } from 'node:test'
import assert from 'node:assert/strict'
import { janitorNotes } from '../src/main/janitor.ts'

const base = { ahead: 2, cwd: '/proj', exists: () => true }
const good = 'REPORT done\ndid: wrote `src/a.ts`\nchecks: tests passed'

test('janitor: a good report has no notes', () => {
  assert.deepEqual(janitorNotes({ ...base, report: good }), [])
})

test('janitor: no commits, and commits n/a with the reason', () => {
  assert.match(janitorNotes({ ...base, report: good, ahead: 0 })[0], /^no commits/)
  assert.deepEqual(janitorNotes({ ...base, report: good, ahead: null, aheadWhy: 'git failed' }), ['commits: n/a (git failed)'])
})

test('janitor: checks line missing, none or empty', () => {
  for (const report of ['REPORT done\ndid: x', 'REPORT done\nchecks: none', 'REPORT done\nchecks:', 'REPORT done\nchecks: N/A']) {
    assert.ok(janitorNotes({ ...base, report }).some((n) => /no checks/.test(n)), report)
  }
})

test('janitor: named relative files that do not exist are listed; absolute, .. and URLs are skipped', () => {
  const report = 'REPORT done\ndid: edited `src/gone.ts` and docs/old.md, also `/etc/x.txt`, `../up/y.ts`, https://example.com/a/b.html, C:\\x\\z.txt\nchecks: ok, ran tests/gone.test.ts'
  const exists = (p: string) => /present/.test(p)
  const notes = janitorNotes({ ...base, report, exists })
  assert.equal(notes.length, 1)
  assert.match(notes[0], /src\/gone\.ts/)
  assert.match(notes[0], /docs\/old\.md/)
  assert.match(notes[0], /tests\/gone\.test\.ts/)
  assert.doesNotMatch(notes[0], /etc|up\/y|example|z\.txt/)
})

test('janitor: existing files are fine', () => {
  assert.deepEqual(janitorNotes({ ...base, report: good, exists: (p) => p.replace(/\\/g, '/') === '/proj/src/a.ts' }), [])
})
