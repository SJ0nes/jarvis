import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openWorkLine, parseSections, progressState, taskState } from '../src/shared/leadRecap.ts'

const open = (md: string): string => openWorkLine(md, 'Alex')

test('open work is named by fixed heading names and item counts only', () => {
  const line = open('## Done\n- a\n## Next\n- secret one\n  more of it\n  - a sub point\n- secret two\n1. secret three\n## Known gaps\n- not placed\n## Gaps\nsecret prose')
  assert.equal(line, 'Its progress file still lists work: Next (3), Gaps (1).')
  assert.equal(open("## What's left\n- a\n## Still to do\n- b\n## Outstanding\n- c\n## TODO:\n- d\n## Remaining work\n- e"), 'Its progress file still lists work: Left (1), To do (2), Remaining (2).')
  assert.equal(open('## Done\n- a\n### Gap\n- b\n## Next\n### Phase 2\n- c\n- d'), 'Its progress file still lists work: Gaps (1), Next (2).')
})

test('unchecked and unfixed headings are next and open work', () => {
  for (const h of ['Not checked', 'Found, not fixed', 'found-not-fixed', 'Found but not fixed']) assert.equal(parseSections(`## ${h}\n- x`, 'Alex')[0].kind, 'next', h)
  assert.equal(
    open('## Not checked\n- a\n## Found, not fixed\n- b\n## found-not-fixed\n- c\n## Found but not fixed\n- d'),
    'Its progress file still lists work: Not checked (1), Found, not fixed (3).'
  )
})

test('empty, none, done, blocked and question sections are not open work', () => {
  for (const md of [
    '',
    '## Next\n\n## Left\n- none\n## Gaps\nNothing.\n## Remaining\n**None yet**\n## To do\n- [x] a\n- ~~b~~',
    '## Done\n- a\n## Blocked\n- b\n## Question for Alex\n- c\n## Left for Alex\n- d\n## Goal\n- e'
  ]) assert.equal(open(md), '', md)
})

test('in a note of dated entries the latest entry speaks for the older ones', () => {
  assert.equal(open('## 2026-11-09\n### Next\n- a\n## 2026-11-01\n### Next\n- b\n- c'), 'Its progress file still lists work: Next (1).')
})

const kinds = (md: string): [string, string][] => parseSections(md, 'Alex').map((s) => [s.heading, s.kind])

test('headings map on their leading words', () => {
  const cases: [string, string][] = [
    ['Goal (from Jarvis, 25 Nov): DONE', 'goal'],
    ['Done (committed locally)', 'done'],
    ['Shipped', 'done'],
    ['Not covered', 'other'],
    ['Not done', 'other'],
    ['Carried over', 'other'],
    ['Question for Alex', 'waiting'],
    ['Blockers', 'waiting'],
    ['Left for the user', 'waiting'],
    ['Left for Alex', 'waiting'],
    ['Waiting on review', 'waiting'],
    ['Needs Alex', 'waiting'],
    ['For the user', 'waiting'],
    ['For reference', 'other'],
    ['Left to do', 'next'],
    ['**Next:**', 'next'],
    ['Still to do', 'next']
  ]
  for (const [heading, kind] of cases) assert.equal(parseSections(`## ${heading}\n- x`, 'Alex')[0].kind, kind, heading)
})

test('a title is not a section, and unplaced sections and the opening text are kept', () => {
  assert.deepEqual(kinds('# Progress\r\nWritten today.\r\n\r\n## Done\r\n- a\r\n### Detail\r\n- b\r\n## Carried over\r\n- c'), [
    ['', 'other'],
    ['Done', 'done'],
    ['Carried over', 'other']
  ])
  assert.deepEqual(kinds('# Goal: ship it\nAll of it.\n## Done\n- a'), [['Goal: ship it', 'goal'], ['Done', 'done']])
  assert.deepEqual(kinds('# Blocked\n- a key'), [['Blocked', 'waiting']])
})

test('lines are trimmed, capped and counted; none is empty', () => {
  const [q, done, goal] = parseSections(`## Question for Alex\n- none\n## Done\n- one\n2. two\n\n* three\nfour\nfive\n${'x'.repeat(300)}\n## Goal\na\nb\nc`, 'Alex')
  assert.equal(q.empty, true)
  assert.deepEqual(done.lines, ['one', 'two', 'three', 'four'])
  assert.equal(done.more, 2)
  assert.equal(done.empty, false)
  assert.deepEqual([goal.lines, goal.more], [['a', 'b'], 1])
  assert.equal(parseSections(`## Done\n${'x'.repeat(300)}`, '')[0].lines[0].length, 201)
  assert.equal(parseSections('## Blocked\n\n## Next\nNothing.', '')[0].empty, true)
})

test('# inside a code fence is not a heading', () => {
  const s = parseSections('## Done\n```sh\n# Blocked\nnpm test\n```\n## Next\n- a', 'Alex')
  assert.deepEqual(s.map((x) => x.kind), ['done', 'next'])
  assert.deepEqual(s[0].lines, ['# Blocked', 'npm test'])
})

test('missing, stale and fresh progress files', () => {
  assert.equal(progressState(null, 10), 'missing')
  assert.equal(progressState({ mtimeMs: 9 }, 10), 'stale')
  assert.equal(progressState({ mtimeMs: 10 }, 10), 'ok')
  assert.equal(progressState({ mtimeMs: 1 }, null), 'ok')
})

test('task states', () => {
  const s = (status: string, hasTask = true, paused = false, closed = false): string => taskState({ status, paused, hasTask, closed })
  assert.equal(s('starting'), 'starting')
  assert.equal(s('working'), 'working')
  assert.equal(s('needs'), 'waiting')
  assert.equal(s('done'), 'idle')
  assert.equal(s('working', true, true), 'paused')
  assert.equal(s('idle', true, true), 'paused')
  assert.equal(s('done', false, false, true), 'finished')
  assert.equal(s('done', false, true, true), 'finished')
  assert.equal(s('idle', false), 'idle')
})

test('deeper headings that can be placed start their own section', () => {
  assert.deepEqual(kinds('# Progress\n## Today\n### Done\n- a\n### Blocked\n- b'), [['Today', 'other'], ['Done', 'done'], ['Blocked', 'waiting']])
  assert.deepEqual(kinds('## Done\n- a\n# Blocked\n- b'), [['Done', 'done'], ['Blocked', 'waiting']])
})

test('frontmatter is stripped and the first heading is the title', () => {
  const s = parseSections('---\r\ntags: x\r\n---\r\n\r\nWritten today.\r\n# Progress\r\n## Done\r\n- a', 'Alex')
  assert.deepEqual(s.map((x) => [x.heading, x.lines]), [['', ['Written today.']], ['Done', ['a']]])
})

test('an inline backtick span at the start of a line is not a fence', () => {
  assert.deepEqual(kinds('## Done\n```npm test``` passes\n## Blocked\n- b'), [['Done', 'done'], ['Blocked', 'waiting']])
})

test("what's next, left or remaining is next", () => {
  for (const h of ["What's next", 'What’s left', "What's remaining", 'What is left']) assert.equal(kinds(`## ${h}\n- x`)[0][1], 'next', h)
})

test('"None yet" is empty, "None open" with more to say is not', () => {
  assert.equal(parseSections('## Question for Alex\n- None yet.', 'Alex')[0].empty, true)
  assert.equal(parseSections('## Question for Alex\nNone open for this batch. Carried: one.', 'Alex')[0].empty, false)
})

const shown = (md: string): [string, boolean | undefined][] => parseSections(md, 'Alex').map((s) => [s.heading, s.latest])

test('a newest-first changelog shows its latest dated entry, marked', () => {
  const md = '# Changelog\n\n## Unreleased\n- later\n\n## v0.27.0 (2026-11-07): inbox\n- a\n### Added\n- b\n\n## v0.26.0 (2026-11-01): voice\n- c'
  assert.deepEqual(shown(md), [['v0.27.0 (2026-11-07): inbox', true], ['Unreleased', undefined], ['v0.26.0 (2026-11-01): voice', undefined]])
  assert.deepEqual(parseSections(md, 'Alex')[0].lines, ['a', 'Added'])
})

test('an oldest-first journal moves its last entry and its sub-sections to the front', () => {
  const md = '# Journal\n## 23 Nov\n### Done\n- a\n## 25 November 2026\nShipped it.\n### Done\n- b\n### Next\n- c\n## Notes\n- d'
  assert.deepEqual(shown(md), [
    ['25 November 2026', true],
    ['Done', true],
    ['Next', true],
    ['23 Nov', undefined],
    ['Done', undefined],
    ['Notes', undefined]
  ])
})

test('dated entries below the shallowest level are still cut out', () => {
  const md = '## History\nold things\n### 2026-11-01\n- a\n### 2026-11-09\n- b\n## Links\n- c'
  assert.deepEqual(shown(md), [['2026-11-09', true], ['History', undefined], ['2026-11-01', undefined], ['Links', undefined]])
  assert.deepEqual(parseSections(md, 'Alex')[0].lines, ['b'])
})

test('equal dates follow the order the note runs in', () => {
  assert.equal(shown('## 2026-11-09: second\n- a\n## 2026-11-09: first\n- b\n## 2026-11-01\n- c')[0][0], '2026-11-09: second')
  assert.equal(shown('## 2026-11-01\n- c\n## 2026-11-09: first\n- a\n## 2026-11-09: second\n- b')[0][0], '2026-11-09: second')
})

test('a date without a year is read in the latest year the other entries name', () => {
  assert.equal(shown('## 3 Nov 2026\n- a\n## 25 Nov\n- b')[0][0], '25 Nov')
})

test('a note without two dated headings of one level is read as before', () => {
  for (const md of [
    '## Goal (from Jarvis, 25 Nov)\n- g\n## Done\n- a\n## Next\n- b',
    '## Done\n- g\n### 2026-11-07\n- b\n## 2026-11-09\n- c',
    '## v0.27.0\n- g\n## v0.26.0\n- b'
  ]) {
    const s = parseSections(md, 'Alex')
    assert.equal(s.some((x) => 'latest' in x), false, md)
    assert.equal(s[0].lines[0], 'g', md)
  }
})
