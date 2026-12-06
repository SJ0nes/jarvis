// The pure side of keeping side-by-side leads apart: touches overlaps and the one-event-per-pair-per-file-set memory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createOverlapMemory, touchOverlaps, touchWarning } from '../src/main/keepApart.ts'

test('touches overlap on the same path, a folder, or a glob, and not otherwise', () => {
  assert.deepEqual(touchOverlaps(['src/main/core.ts'], ['.\\src\\Main\\core.ts']), ['src/main/core.ts'])
  assert.equal(touchOverlaps(['src/main/'], ['src/main/core.ts']).length, 1)
  assert.equal(touchOverlaps(['src/**/*.ts'], ['src/main/core.ts']).length, 1)
  assert.equal(touchOverlaps(['src/main/*.ts'], ['src/*/core.ts']).length, 1)
  assert.equal(touchOverlaps(['**/*.md'], ['docs/a.md']).length, 1)
  assert.deepEqual(touchOverlaps(['src/*.ts'], ['src/main/core.ts']), [])
  assert.deepEqual(touchOverlaps(['src/main/*.ts'], ['src/main/*.css']), [])
  assert.deepEqual(touchOverlaps(['src/main'], ['src/mainly.ts', 'tests/a.ts']), [])
})

test('the warning names each other lead and the overlapping paths; nothing without an overlap', () => {
  const others = [{ id: 'lead-demo', touches: ['src/a.ts'] }, { id: 'lead-demo--b', touches: ['docs'] }, { id: 'lead-demo--c' }]
  const w = touchWarning(['src/a.ts'], others)
  assert.match(w, /lead-demo \(src\/a\.ts\)/)
  assert.doesNotMatch(w, /lead-demo--b/)
  assert.equal(touchWarning(['tests/x.ts'], others), '')
  assert.equal(touchWarning(undefined, others), '')
})

test('malformed globs never throw and compare as plain names', () => {
  for (const p of ['[', '{', '[z-a]', 'a{']) {
    assert.deepEqual(touchOverlaps([p], ['abc']), [], p)
    assert.deepEqual(touchOverlaps([p], ['src/main/core.ts']), [], p)
    assert.equal(touchWarning([p], [{ id: 'x', touches: ['src/' + p] }]), '', p)
    assert.deepEqual(touchOverlaps([p], [p]), [p.toLowerCase()], p)
  }
  assert.match(touchWarning(['a{'], [{ id: 'x', touches: ['a{'] }]), /x \(a\{\)/)
})

test('a long run of ** segments does not blow up', { timeout: 20_000 }, () => {
  const stars = Array(16).fill('**').join('/')
  const t = Date.now()
  // A folder x also covers x/y, so these do overlap; the point is how fast it is answered.
  assert.equal(touchOverlaps([stars + '/x'], [stars + '/y']).length, 1)
  assert.equal(touchOverlaps([stars + '/x'], ['src/*.ts']).length, 0)
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`)
})

test('one overlap per pair of leads per file set', () => {
  const memory = createOverlapMemory()
  const a = { id: 'a', project: 'Demo', files: ['x.ts', 'y.ts', 'docs/progress.md'] }
  const b = { id: 'b', project: 'Demo', files: ['x.ts', 'docs/progress.md', '.jarvis/ticket.md'] }
  const other = { id: 'c', project: 'Two', files: ['x.ts'] }
  assert.deepEqual(memory.step([a, b, other]), [{ a: 'a', b: 'b', project: 'Demo', files: ['x.ts'] }])
  assert.deepEqual(memory.step([b, a]), [])
  assert.deepEqual(memory.step([a, { ...b, files: ['y.ts', 'x.ts'] }]).map((o) => o.files), [['x.ts', 'y.ts']])
  // Back to a set already told: nothing new.
  assert.deepEqual(memory.step([a, b]), [])
  // A lead that has ended is forgotten, so a later one under the same id is told afresh.
  memory.forget('b')
  assert.equal(memory.step([a, b]).length, 1)
})
