import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addTokenNotes, readTokenNotes, tokenNotesPath } from '../src/main/tokenNotes.ts'

const tmp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-tn-'))
const HEADER = '# Token efficiency notes\n\nLessons and proposed changes from each token debrief, newest last.\n'
const at = new Date(2026, 4, 3, 12, 0, 0)

test('creates the file with a header and the exact entry format', () => {
  const map = tmp()
  const out = addTokenNotes(map, { summary: 'One big lead task.', lessons: [{ text: 'Reads\nrepeat', repeat: false }], proposals: [{ text: 'Cap reads', repeat: false }] }, at)
  const path = tokenNotesPath(map)
  assert.equal(path, join(map, 'Research', 'Token efficiency notes.md'))
  assert.equal(readFileSync(path, 'utf8'), `${HEADER}\n## 2026-05-03\n\nOne big lead task.\n\n### Lessons\n- (new) Reads repeat\n\n### Proposals\n- (new) Cap reads\n`)
  assert.ok(out.includes(path))
  assert.ok(out.includes('New proposals: Cap reads'))
})

test('a second add appends below the first, with repeat marks and the new list', () => {
  const map = tmp()
  addTokenNotes(map, { lessons: [{ text: 'a', repeat: false }], proposals: [{ text: 'p1', repeat: false }] }, at)
  const out = addTokenNotes(map, { lessons: [{ text: 'a again', repeat: true }], proposals: [{ text: 'p1', repeat: true }, { text: 'p2', repeat: false }] }, new Date(2026, 4, 4, 9))
  const text = readFileSync(tokenNotesPath(map), 'utf8')
  assert.ok(text.startsWith(HEADER))
  assert.equal(text.split('# Token efficiency notes').length, 2)
  assert.ok(text.indexOf('## 2026-05-03') < text.indexOf('## 2026-05-04'))
  assert.ok(text.endsWith('\n## 2026-05-04\n\n### Lessons\n- (repeat) a again\n\n### Proposals\n- (repeat) p1\n- (new) p2\n'))
  assert.ok(out.includes('New proposals: p2'))
  assert.ok(!out.includes('p1'))
  assert.match(addTokenNotes(map, { lessons: [], proposals: [{ text: 'p1', repeat: true }] }, at), /No new proposals; all were repeats\./)
})

test('an empty entry is refused and writes nothing', () => {
  const map = tmp()
  assert.match(addTokenNotes(map, { summary: 'x', lessons: [], proposals: [] }, at), /nothing/i)
  assert.equal(existsSync(tokenNotesPath(map)), false)
})

test('a read-only vault is refused and writes nothing', () => {
  const vault = tmp()
  const map = join(vault, 'Jarvis')
  const out = addTokenNotes(map, { lessons: [{ text: 'a', repeat: false }], proposals: [] }, at, [{ path: vault, access: 'read' }])
  assert.match(out, /read-only/)
  assert.equal(existsSync(join(map, 'Research')), false)
})

test('read says there are no notes when the file is missing', () => {
  const map = tmp()
  const out = readTokenNotes(map)
  assert.ok(out.startsWith('No token notes yet.'))
  assert.ok(out.includes(tokenNotesPath(map)))
})

test('read returns a short file whole and trims a long one at an entry heading', () => {
  const map = tmp()
  addTokenNotes(map, { lessons: [{ text: 'short', repeat: false }], proposals: [] }, at)
  assert.equal(readTokenNotes(map), readFileSync(tokenNotesPath(map), 'utf8'))
  for (let i = 0; i < 40; i++) addTokenNotes(map, { lessons: [{ text: `lesson ${i} ${'x'.repeat(500)}`, repeat: false }], proposals: [] }, at)
  const out = readTokenNotes(map)
  const [first, ...rest] = out.split('\n')
  assert.match(first, /older entries/i)
  assert.ok(out.length <= 12_000 + first.length + 2)
  assert.ok(rest.join('\n').startsWith('## '))
  assert.ok(out.includes('lesson 39'))
  assert.ok(!out.includes('lesson 0 '))
})
