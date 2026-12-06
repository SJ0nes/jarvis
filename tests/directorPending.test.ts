import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { append, putBack, takeAll } from '../src/main/directorPending.ts'

const file = () => join(mkdtempSync(join(tmpdir(), 'dpend-')), 'director-pending.jsonl')

test('append then take returns the lines in order', () => {
  const f = file()
  append(f, 'one')
  append(f, 'two')
  assert.deepEqual(takeAll(f), ['one', 'two'])
})

test('a corrupt line is skipped', () => {
  const f = file()
  append(f, 'one')
  appendFileSync(f, 'not json\n{"line":5}\n')
  append(f, 'two')
  assert.deepEqual(takeAll(f), ['one', 'two'])
})

test('a missing file gives []', () => {
  assert.deepEqual(takeAll(file()), [])
})

test('take empties the file', () => {
  const f = file()
  append(f, 'one')
  takeAll(f)
  assert.equal(readFileSync(f, 'utf8'), '')
  assert.deepEqual(takeAll(f), [])
})

test('putBack then take returns the lines', () => {
  const f = file()
  putBack(f, ['a', 'b'])
  assert.deepEqual(takeAll(f), ['a', 'b'])
})
