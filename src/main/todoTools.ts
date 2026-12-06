// What the to-do store says to the Director, the front voice, a Discord message and the screen.
import { addTodo, dropTodo, listTodos, markDone, type Todo, type TodoResult } from './todos.ts'

export interface TodoAdd {
  project: string
  text: string
  userAsked: boolean
  mode?: Todo['mode']
  priority?: Todo['priority']
  finishTest?: string
}
export interface TodoFilter {
  project?: string
  status?: Todo['status'] | 'all'
}
/** The open items for the screen, or the n/a string, and how many lines of the file were skipped. */
export interface OpenTodos {
  items: Todo[] | string
  bad: number
}

const USAGE = 'Usage: todo <project> <text>'
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim()

function line(i: Todo): string {
  const source = i.source === 'user' ? 'user' : 'suggestion (not asked for)'
  const finish = i.finishTest ? ` · done when: ${flat(i.finishTest)}` : ''
  return `${i.id} · ${i.project} · ${i.mode} · priority ${i.priority} · ${source} · ${flat(i.text)}${finish}`
}

const closed = (r: TodoResult, did: string, not: string): string =>
  'item' in r ? `${did} ${r.item.id} (${r.item.project}): ${flat(r.item.text)}` : `${not}: ${r.refused}`

export function createTodoTools(dataDir: string, projectNames: () => string[], mapName: (name: string) => string | undefined) {
  const names = (): string => projectNames().join(', ') || 'none'
  const unknown = (name: string): string => `No project named ${name}. Projects: ${names()}.`

  return {
    add(a: TodoAdd): string {
      const project = mapName(a.project)
      if (!project) return unknown(a.project)
      const r = addTodo(dataDir, { project, text: a.text, mode: a.mode ?? 'needs-me', priority: a.priority, finishTest: a.finishTest, source: a.userAsked ? 'user' : 'director-suggestion' })
      if ('refused' in r) return `Not added: ${r.refused}`
      return `Added ${r.item.id} to ${project}'s to-do list${a.userAsked ? '' : ' as a suggestion'}.`
    },

    list(f: TodoFilter): string {
      const project = f.project === undefined ? undefined : mapName(f.project)
      if (f.project !== undefined && !project) return unknown(f.project)
      const status = f.status ?? 'open'
      const all = status === 'all'
      const list = listTodos(dataDir, { project, status: all ? undefined : status })
      if (typeof list === 'string') return list
      const out = list.items.map((i) => (all ? `${line(i)} · ${i.status}` : line(i)))
      if (!out.length) out.push(`No ${all ? '' : `${status} `}to-do items${project ? ` for ${project}` : ''}.`)
      if (list.bad) out.push(`${list.bad} ${list.bad === 1 ? 'line' : 'lines'} in todos.jsonl could not be read.`)
      return out.join('\n')
    },

    done: (id: string): string => closed(markDone(dataDir, id), 'Ticked off', 'Not ticked off'),
    drop: (id: string): string => closed(dropTodo(dataDir, id), 'Dropped', 'Not dropped'),

    open(): OpenTodos {
      const list = listTodos(dataDir, { status: 'open' })
      return typeof list === 'string' ? { items: list, bad: 0 } : list
    },

    /** `<project> <text>` from a message: the longest project name that starts the words. */
    fromWords(words: string): string {
      const said = words.trim()
      if (!said) return USAGE
      const low = said.toLowerCase()
      const project = projectNames()
        .filter((n) => low.startsWith(n.toLowerCase()) && /^(\s|$)/.test(said.slice(n.length)))
        .sort((a, b) => b.length - a.length)[0]
      if (!project) return `No project by that name. Projects: ${names()}.`
      const text = said.slice(project.length).trim()
      if (!text) return USAGE
      const r = addTodo(dataDir, { project, text, mode: 'needs-me', source: 'user' })
      return 'refused' in r ? `Not added: ${r.refused}` : `Added to ${project}'s to-do list.`
    }
  }
}
