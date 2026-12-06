import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTodoTools } from '../src/main/todoTools.ts'
import { listTodos, todosFile, type Todo, type TodoList } from '../src/main/todos.ts'

const NAMES = ['Shop', 'Shop Front', 'Blog']
const rig = (names = NAMES) => {
  const dir = mkdtempSync(join(tmpdir(), 'todo-tools-'))
  const tools = createTodoTools(dir, () => names, (n) => names.find((x) => x.toLowerCase() === n.trim().toLowerCase()))
  const items = (): Todo[] => (listTodos(dir) as TodoList).items
  return { dir, tools, items }
}

test('add stores the map name, the defaults and the source, and says when it is a suggestion', () => {
  const r = rig()
  const said = r.tools.add({ project: ' shop ', text: 'tidy the tests', userAsked: true })
  const [a] = r.items()
  assert.equal(said, `Added ${a.id} to Shop's to-do list.`)
  assert.deepEqual([a.project, a.source, a.mode, a.priority, a.finishTest], ['Shop', 'user', 'needs-me', 2, null])
  const idea = r.tools.add({ project: 'Blog', text: 'new theme', userAsked: false, mode: 'unattended', priority: 1, finishTest: 'it builds' })
  const b = r.items()[0]
  assert.equal(idea, `Added ${b.id} to Blog's to-do list as a suggestion.`)
  assert.deepEqual([b.source, b.mode, b.priority, b.finishTest], ['director-suggestion', 'unattended', 1, 'it builds'])
})

test('add for an unknown project lists the project names and stores nothing', () => {
  const r = rig()
  assert.equal(r.tools.add({ project: 'Garden', text: 'x', userAsked: true }), 'No project named Garden. Projects: Shop, Shop Front, Blog.')
  assert.match(r.tools.add({ project: 'Shop', text: '  ', userAsked: true }), /^Not added: the text is empty/)
  assert.deepEqual(r.items(), [])
})

test('list lines carry everything, open by default, with a status and project filter', () => {
  const r = rig()
  assert.equal(r.tools.list({}), 'No open to-do items.')
  r.tools.add({ project: 'Shop', text: 'first\nsecond', userAsked: true, finishTest: 'checks pass' })
  r.tools.add({ project: 'Blog', text: 'idea', userAsked: false, mode: 'unattended', priority: 3 })
  const [a, b] = r.items()
  const lineA = `${a.id} · Shop · needs-me · priority 2 · user · first second · done when: checks pass`
  const lineB = `${b.id} · Blog · unattended · priority 3 · suggestion (not asked for) · idea`
  assert.equal(r.tools.list({}), `${lineA}\n${lineB}`)
  assert.equal(r.tools.list({ project: 'blog' }), lineB)
  assert.equal(r.tools.list({ project: 'Shop Front' }), 'No open to-do items for Shop Front.')
  assert.equal(r.tools.list({ project: 'Garden' }), 'No project named Garden. Projects: Shop, Shop Front, Blog.')
  assert.equal(r.tools.done(a.id), `Ticked off ${a.id} (Shop): first second`)
  assert.equal(r.tools.drop(b.id), `Dropped ${b.id} (Blog): idea`)
  assert.equal(r.tools.list({}), 'No open to-do items.')
  assert.equal(r.tools.list({ status: 'done' }), lineA)
  assert.equal(r.tools.list({ status: 'dropped' }), lineB)
  assert.equal(r.tools.list({ status: 'all' }), `${lineA} · done\n${lineB} · dropped`)
  assert.match(r.tools.done(a.id), /^Not ticked off: .*already done/)
  assert.match(r.tools.drop('nope'), /^Not dropped: .*nope/)
})

test('skipped lines are counted, and an unreadable file is n/a', () => {
  const r = rig()
  r.tools.add({ project: 'Shop', text: 'a', userAsked: true })
  appendFileSync(todosFile(r.dir), 'torn\n')
  assert.match(r.tools.list({}), /\n1 line in todos\.jsonl could not be read\.$/)
  assert.deepEqual([r.tools.open().bad, r.tools.open().items.length], [1, 1])
  const u = rig()
  mkdirSync(todosFile(u.dir))
  assert.match(u.tools.list({}), /^n\/a \(TODOS-UNREADABLE\)/)
  const open = u.tools.open()
  assert.match(typeof open.items === 'string' ? open.items : '', /^n\/a \(TODOS-UNREADABLE\)/)
  assert.equal(open.bad, 0)
  assert.match(u.tools.fromWords('shop x'), /TODOS-UNREADABLE/)
})

test('words from a message: the longest project name that starts them, the rest is the text', () => {
  const r = rig()
  assert.equal(r.tools.fromWords('SHOP front paint the sign'), "Added to Shop Front's to-do list.")
  assert.equal(r.tools.fromWords('shop frontage survey'), "Added to Shop's to-do list.")
  assert.deepEqual(r.items().map((i) => [i.project, i.text, i.source, i.mode]), [
    ['Shop Front', 'paint the sign', 'user', 'needs-me'],
    ['Shop', 'frontage survey', 'user', 'needs-me']
  ])
  const usage = 'Usage: todo <project> <text>'
  for (const words of ['', '  ', 'shop', 'Shop Front']) assert.equal(r.tools.fromWords(words), usage, words)
  assert.equal(r.tools.fromWords('shopping list'), 'No project by that name. Projects: Shop, Shop Front, Blog.')
  assert.equal(r.items().length, 2)
  assert.equal(rig([]).tools.fromWords('shop x'), 'No project by that name. Projects: none.')
})
