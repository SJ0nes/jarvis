// Per-project to-do lists, kept in todos.jsonl: one line per operation (add, done, drop), only ever appended to,
// and the state rebuilt on every read.
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { record } from './checkin.ts'
import { na } from './debrief.ts'
import { eventsFile, logEvent } from './events.ts'
import type { Na } from './scorecard.ts'

const MODES = ['unattended', 'needs-me'] as const
const PRIORITIES = [1, 2, 3] as const
const SOURCES = ['user', 'director-suggestion'] as const

export interface Todo {
  id: string
  project: string
  text: string
  /** 'unattended': safe to do with the user away. */
  mode: (typeof MODES)[number]
  /** 1 is high. */
  priority: (typeof PRIORITIES)[number]
  finishTest: string | null
  source: (typeof SOURCES)[number]
  status: 'open' | 'done' | 'dropped'
  addedAt: string
  closedAt: string | null
}

export type NewTodo = Pick<Todo, 'project' | 'text' | 'mode' | 'source'> & { priority?: Todo['priority']; finishTest?: string | null }
export interface TodoList {
  items: Todo[]
  /** Lines of the file that were skipped as torn or wrong. */
  bad: number
}
export type TodoResult = { item: Todo } | { refused: string }

export const todosFile = (dataDir: string): string => join(dataDir, 'todos.jsonl')

const filled = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** Why these fields cannot make an item; null when they can. */
function problem(f: Record<string, unknown>): string | null {
  if (!filled(f.project)) return 'the project is empty.'
  if (!filled(f.text)) return 'the text is empty.'
  if (!MODES.includes(f.mode as Todo['mode'])) return `the mode must be one of ${MODES.join(', ')}.`
  if (!SOURCES.includes(f.source as Todo['source'])) return `the source must be one of ${SOURCES.join(', ')}.`
  if (!PRIORITIES.includes(f.priority as Todo['priority'])) return `the priority must be one of ${PRIORITIES.join(', ')}.`
  if (f.finishTest !== null && typeof f.finishTest !== 'string') return 'the finish test must be text or null.'
  return null
}

/** Applies one line to the items; false when the line is torn or wrong. */
function replay(items: Map<string, Todo>, line: string): boolean {
  let e: Record<string, unknown>
  try {
    e = JSON.parse(line) as Record<string, unknown>
  } catch {
    return false
  }
  if (!e || !filled(e.id) || !filled(e.at) || Number.isNaN(Date.parse(e.at))) return false
  const item = items.get(e.id)
  if (e.op === 'done' || e.op === 'drop') {
    // The first close wins. A close with no add before it is a wrong line.
    if (!item) return false
    if (item.status === 'open') items.set(item.id, { ...item, status: e.op === 'done' ? 'done' : 'dropped', closedAt: e.at })
    return true
  }
  if (e.op !== 'add' || item || problem(e)) return false
  const { id, project, text, mode, priority, finishTest, source, at } = e as unknown as Todo & { at: string }
  items.set(id, { id, project, text, mode, priority, finishTest, source, status: 'open', addedAt: at, closedAt: null })
  return true
}

/** A missing file is empty; any other read failure is n/a. */
function read(dataDir: string): { items: Map<string, Todo>; bad: number; torn: boolean } | Na {
  let content = ''
  try {
    content = readFileSync(todosFile(dataDir), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return na('TODOS-UNREADABLE', 'todos.jsonl cannot be read.')
  }
  const items = new Map<string, Todo>()
  let bad = 0
  for (const line of content.split('\n')) if (line.trim() && !replay(items, line)) bad++
  return { items, bad, torn: content !== '' && !content.endsWith('\n') }
}

/** Items by priority, then oldest first. A project name matches whatever its case. */
export function listTodos(dataDir: string, filter: { project?: string; status?: Todo['status'] } = {}): TodoList | Na {
  const state = read(dataDir)
  if (typeof state === 'string') return state
  const project = filter.project?.trim().toLowerCase()
  const items = [...state.items.values()]
    .filter((i) => (project === undefined || i.project.toLowerCase() === project) && (!filter.status || i.status === filter.status))
    .sort((a, b) => a.priority - b.priority || Date.parse(a.addedAt) - Date.parse(b.addedAt))
  return { items, bad: state.bad }
}

/** Appends one operation, on a new line when the file ends in a torn one. */
function append(dataDir: string, torn: boolean, entry: Record<string, unknown>, item: Todo): TodoResult {
  try {
    mkdirSync(dataDir, { recursive: true })
    if (torn) appendFileSync(todosFile(dataDir), '\n')
    record(todosFile(dataDir), entry)
  } catch {
    return { refused: na('TODOS-UNWRITABLE', 'todos.jsonl cannot be written.') }
  }
  return { item }
}

export function addTodo(dataDir: string, input: NewTodo): TodoResult {
  const fields = { ...input, priority: input.priority ?? 2, finishTest: input.finishTest ?? null }
  const why = problem(fields)
  if (why) return { refused: why }
  const state = read(dataDir)
  if (typeof state === 'string') return { refused: state }
  const { mode, priority, source } = fields
  const kept = { id: randomUUID(), project: fields.project.trim(), text: fields.text.trim(), mode, priority, finishTest: fields.finishTest?.trim() || null, source }
  const at = new Date().toISOString()
  const result = append(dataDir, state.torn, { at, op: 'add', ...kept }, { ...kept, status: 'open', addedAt: at, closedAt: null })
  if ('item' in result) logEvent(eventsFile(dataDir), { kind: 'todo-added', todo: kept.id, project: kept.project, source, mode })
  return result
}

function close(dataDir: string, id: string, op: 'done' | 'drop'): TodoResult {
  const state = read(dataDir)
  if (typeof state === 'string') return { refused: state }
  const item = state.items.get(id)
  if (!item) return { refused: `there is no to-do item with the id "${id}".` }
  if (item.status !== 'open') return { refused: `the to-do item "${id}" is already ${item.status}.` }
  const at = new Date().toISOString()
  const result = append(dataDir, state.torn, { at, op, id }, { ...item, status: op === 'done' ? 'done' : 'dropped', closedAt: at })
  if (op === 'done' && 'item' in result) logEvent(eventsFile(dataDir), { kind: 'todo-done', todo: id, project: item.project, addedAt: item.addedAt })
  return result
}

export const markDone = (dataDir: string, id: string): TodoResult => close(dataDir, id, 'done')
export const dropTodo = (dataDir: string, id: string): TodoResult => close(dataDir, id, 'drop')
