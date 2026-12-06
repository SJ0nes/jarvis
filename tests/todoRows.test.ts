import { test } from 'node:test'
import assert from 'node:assert/strict'
import { badLine, byProject, marks, sessionTodo, todoTitle, todoWhy } from '../src/renderer/src/todoRows.ts'
import type { Todo } from '../src/main/todos.ts'

const todo = (id: string, over: Partial<Todo> = {}): Todo => ({
  id, project: 'Shop', text: id, mode: 'needs-me', priority: 2, finishTest: null, source: 'user', status: 'open', addedAt: '2026-11-20T10:00:00.000Z', closedAt: null, ...over
})
const NA = 'n/a (TODOS-UNREADABLE): todos.jsonl cannot be read.'

test('items group by project whatever its case, keeping the order they came in', () => {
  const groups = byProject([todo('a'), todo('b', { project: 'Blog' }), todo('c', { project: 'shop' })])
  assert.deepEqual(groups.map((g) => [g.project, g.items.map((i) => i.id)]), [['Shop', ['a', 'c']], ['Blog', ['b']]])
  assert.deepEqual(byProject([]), [])
})

test('the title counts the open items, with no count when they cannot be read', () => {
  assert.equal(todoTitle([todo('a'), todo('b')]), 'To-do (2)')
  assert.equal(todoTitle([]), 'To-do (0)')
  assert.equal(todoTitle(NA), 'To-do')
})

test("a session row counts its project's items, and says n/a rather than 0 when unreadable", () => {
  const items = [todo('a'), todo('b', { project: 'Blog' }), todo('c', { project: 'shop' })]
  assert.equal(sessionTodo(items, 'SHOP'), '2 to-do')
  assert.equal(sessionTodo(items, 'Garden'), '0 to-do')
  assert.equal(sessionTodo(NA, 'Shop'), 'to-do n/a')
})

test('with skipped lines a count is a floor, in the row and the title', () => {
  assert.equal(sessionTodo([todo('a')], 'Shop', 1), '1+ to-do')
  assert.equal(sessionTodo([], 'Shop', 2), '0+ to-do')
  assert.equal(todoTitle([todo('a')], 1), 'To-do (1+)')
})

test('a row explains a count that is n/a or incomplete, and says nothing otherwise', () => {
  assert.equal(todoWhy(NA, 0), NA)
  assert.equal(todoWhy([], 1), '1 line in todos.jsonl could not be read.')
  assert.equal(todoWhy([], 0), undefined)
})

test('marks are words: the mode always, a priority only when not normal, and a suggestion', () => {
  assert.deepEqual(marks(todo('a')), [{ text: 'Needs me', warn: true }])
  assert.deepEqual(marks(todo('b', { mode: 'unattended', priority: 1, source: 'director-suggestion' })).map((m) => m.text), ['Safe unattended', 'High priority', 'Suggested by Jarvis'])
  assert.deepEqual(marks(todo('c', { mode: 'unattended', priority: 3 })), [{ text: 'Safe unattended', warn: false }, { text: 'Low priority', warn: false }])
})

test('skipped lines get one line, and none gets no line', () => {
  assert.equal(badLine(0), null)
  assert.equal(badLine(1), '1 line in todos.jsonl could not be read.')
  assert.equal(badLine(3), '3 lines in todos.jsonl could not be read.')
})
