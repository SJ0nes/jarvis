import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addTodo, dropTodo, listTodos, markDone, todosFile, type NewTodo, type Todo, type TodoList, type TodoResult } from '../src/main/todos.ts'

const dir = (): string => mkdtempSync(join(tmpdir(), 'todos-'))
const input = (o: Partial<NewTodo> = {}): NewTodo => ({ project: 'Shop', text: 'tidy the tests', mode: 'unattended', source: 'user', ...o })
const added = (r: TodoResult): Todo => {
  if ('refused' in r) assert.fail(r.refused)
  return r.item
}
const refused = (r: TodoResult): string => {
  if (!('refused' in r)) assert.fail('expected a refusal')
  return r.refused
}
const listed = (r: TodoList | string): TodoList => {
  if (typeof r === 'string') assert.fail(r)
  return r
}
const raw = (d: string): string => readFileSync(todosFile(d), 'utf8')
const addLine = (id: string, at: string, o: object = {}): string =>
  JSON.stringify({ at, op: 'add', id, project: 'Shop', text: id, mode: 'unattended', priority: 2, finishTest: null, source: 'user', ...o })

test('a missing file is an empty list', () => {
  const d = dir()
  assert.deepEqual(listTodos(d), { items: [], bad: 0 })
  assert.equal(existsSync(todosFile(d)), false)
})

test('add fills the defaults, keeps what was given and is listed', () => {
  const d = dir()
  const a = added(addTodo(d, input()))
  assert.ok(a.id)
  assert.deepEqual([a.priority, a.finishTest, a.status, a.closedAt], [2, null, 'open', null])
  assert.equal(new Date(a.addedAt).toISOString(), a.addedAt)
  const b = added(addTodo(d, input({ mode: 'needs-me', priority: 1, finishTest: 'npm test passes', source: 'director-suggestion' })))
  assert.notEqual(a.id, b.id)
  assert.deepEqual(listed(listTodos(d)), { items: [b, a], bad: 0 })
})

test('add trims what it keeps, and a blank finish test is none', () => {
  const d = dir()
  const a = added(addTodo(d, input({ project: ' Shop ', text: ' tidy \n', finishTest: '  ' })))
  assert.deepEqual([a.project, a.text, a.finishTest], ['Shop', 'tidy', null])
  assert.equal(added(addTodo(d, input({ finishTest: ' it runs ' }))).finishTest, 'it runs')
})

test('add creates the data folder when it is not there yet', () => {
  const d = join(dir(), 'data')
  added(addTodo(d, input()))
  assert.equal(listed(listTodos(d)).items.length, 1)
})

test('add refuses empty or bad fields and writes nothing', () => {
  const d = dir()
  const bad: object[] = [
    { project: '' }, { project: '  ' }, { project: undefined }, { text: '' }, { text: ' \n ' }, { text: 7 },
    { mode: 'whenever' }, { mode: undefined }, { source: 'lead' }, { priority: 0 }, { priority: 4 }, { priority: '1' }, { finishTest: 5 }
  ]
  for (const o of bad) assert.ok(refused(addTodo(d, { ...input(), ...o } as NewTodo)), JSON.stringify(o))
  assert.equal(existsSync(todosFile(d)), false)
})

test('done and drop close an item by appending, never rewriting', () => {
  const d = dir()
  const a = added(addTodo(d, input({ text: 'a' })))
  const b = added(addTodo(d, input({ text: 'b' })))
  const before = raw(d)
  const done = added(markDone(d, a.id))
  const dropped = added(dropTodo(d, b.id))
  assert.equal(done.status, 'done')
  assert.equal(dropped.status, 'dropped')
  assert.equal(new Date(done.closedAt ?? '').toISOString(), done.closedAt)
  assert.ok(raw(d).startsWith(before))
  assert.equal(raw(d).trimEnd().split('\n').length, 4)
  assert.deepEqual(listed(listTodos(d)).items, [done, dropped])
})

test('closing an unknown or already closed id is refused and writes nothing', () => {
  const d = dir()
  assert.match(refused(markDone(d, 'nope')), /nope/)
  assert.equal(existsSync(todosFile(d)), false)
  const a = added(addTodo(d, input()))
  const done = added(markDone(d, a.id))
  const before = raw(d)
  assert.match(refused(markDone(d, a.id)), /done/)
  assert.match(refused(dropTodo(d, a.id)), /done/)
  assert.ok(refused(dropTodo(d, 'nope')))
  assert.equal(raw(d), before)
  assert.deepEqual(listed(listTodos(d)).items, [done])
})

test('on replay the first close wins', () => {
  const d = dir()
  const close = (op: string, at: string): string => JSON.stringify({ at, op, id: 'x' })
  writeFileSync(todosFile(d), [addLine('x', '2026-01-01T00:00:00.000Z'), close('drop', '2026-01-02T00:00:00.000Z'), close('done', '2026-01-03T00:00:00.000Z'), ''].join('\n'))
  const [x] = listed(listTodos(d)).items
  assert.deepEqual([x.status, x.closedAt], ['dropped', '2026-01-02T00:00:00.000Z'])
})

test('list filters by project and status, sorted by priority then oldest first', () => {
  const d = dir()
  writeFileSync(
    todosFile(d),
    [
      addLine('late-2', '2026-01-03T00:00:00.000Z'),
      addLine('low', '2026-01-01T00:00:00.000Z', { priority: 3 }),
      addLine('early-2', '2026-01-02T00:00:00.000Z'),
      addLine('high', '2026-01-04T00:00:00.000Z', { priority: 1 }),
      addLine('other', '2026-01-01T00:00:00.000Z', { project: 'Blog' }),
      JSON.stringify({ at: '2026-01-05T00:00:00.000Z', op: 'done', id: 'early-2' }),
      ''
    ].join('\n')
  )
  const ids = (f?: Parameters<typeof listTodos>[1]): string[] => listed(listTodos(d, f)).items.map((i) => i.id)
  assert.deepEqual(ids(), ['high', 'other', 'early-2', 'late-2', 'low'])
  assert.deepEqual(ids({ project: ' shop ' }), ['high', 'early-2', 'late-2', 'low'])
  assert.deepEqual(ids({ status: 'open' }), ['high', 'other', 'late-2', 'low'])
  assert.deepEqual(ids({ project: 'Shop', status: 'done' }), ['early-2'])
  assert.deepEqual(ids({ status: 'dropped' }), [])
})

test('an unreadable file is n/a, and nothing is written', () => {
  const d = dir()
  mkdirSync(todosFile(d))
  const r = listTodos(d)
  assert.match(typeof r === 'string' ? r : '', /^n\/a \(TODOS-UNREADABLE\): /)
  for (const result of [addTodo(d, input()), markDone(d, 'x'), dropTodo(d, 'x')]) assert.match(refused(result), /TODOS-UNREADABLE/)
  assert.ok(statSync(todosFile(d)).isDirectory())
})

test('a failed write is a refusal', () => {
  const d = dir()
  const a = added(addTodo(d, input()))
  const before = raw(d)
  chmodSync(todosFile(d), 0o444)
  try {
    for (const result of [addTodo(d, input()), markDone(d, a.id), dropTodo(d, a.id)]) assert.match(refused(result), /TODOS-UNWRITABLE/)
    assert.equal(raw(d), before)
  } finally {
    chmodSync(todosFile(d), 0o644)
  }
})

test('bad lines are skipped and counted', () => {
  const d = dir()
  const at = '2026-01-01T00:00:00.000Z'
  const bad = [
    'not json', 'null', '[]', '"text"',
    addLine('a', at, { mode: 'x' }), addLine('b', at, { priority: 9 }), addLine('c', at, { source: 'x' }), addLine('e', at, { text: '' }),
    addLine('f', at, { project: 3 }), addLine('g', at, { finishTest: 1 }), addLine('h', 'yesterday'), addLine('', at),
    JSON.stringify({ at, op: 'reopen', id: 'good' }), JSON.stringify({ at, op: 'done' }),
    addLine('good', at, { text: 'a second add of the same id' }),
    JSON.stringify({ at, op: 'done', id: 'never-added' })
  ]
  writeFileSync(todosFile(d), [addLine('good', at), ...bad, ''].join('\n'))
  const r = listed(listTodos(d))
  assert.deepEqual(r.items.map((i) => [i.id, i.text, i.status]), [['good', 'good', 'open']])
  assert.equal(r.bad, bad.length)
})

test('after a torn last line the next record starts on its own line', () => {
  const d = dir()
  const a = added(addTodo(d, input({ text: 'a' })))
  writeFileSync(todosFile(d), `${raw(d)}{"at":"2026-01-01T00:00:00.000Z","op":"ad`)
  const torn = raw(d)
  assert.equal(listed(listTodos(d)).bad, 1)
  const b = added(addTodo(d, input({ text: 'b' })))
  assert.ok(raw(d).startsWith(`${torn}\n`))
  assert.deepEqual(listed(listTodos(d)), { items: [a, b], bad: 1 })
  writeFileSync(todosFile(d), `${raw(d)}{"torn`)
  added(markDone(d, a.id))
  assert.deepEqual(listed(listTodos(d, { status: 'done' })).items.map((i) => i.id), [a.id])
})
