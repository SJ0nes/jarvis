// Counting, grouping and wording for the to-do pop-up and the Sessions rows.
import type { Todo } from '../../main/todos.ts'

/** The open items, or the n/a string when the file cannot be read. */
type Items = Todo[] | string

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Groups by project whatever its case, in the order the items come. */
export function byProject(items: Todo[]): { project: string; items: Todo[] }[] {
  const groups: { project: string; items: Todo[] }[] = []
  for (const item of items) {
    const group = groups.find((g) => same(g.project, item.project))
    if (group) group.items.push(item)
    else groups.push({ project: item.project, items: [item] })
  }
  return groups
}

// With lines skipped, a count is only a floor, so it carries a "+".
const count = (n: number, bad: number): string => `${n}${bad ? '+' : ''}`

export const todoTitle = (items: Items, bad = 0): string => (typeof items === 'string' ? 'To-do' : `To-do (${count(items.length, bad)})`)

export const sessionTodo = (items: Items, project: string, bad = 0): string =>
  typeof items === 'string' ? 'to-do n/a' : `${count(items.filter((i) => same(i.project, project)).length, bad)} to-do`

/** The tooltip behind a count that is n/a or only a floor. */
export const todoWhy = (items: Items, bad: number): string | undefined => (typeof items === 'string' ? items : badLine(bad) ?? undefined)

export function marks(item: Todo): { text: string; warn: boolean }[] {
  const out = [item.mode === 'needs-me' ? { text: 'Needs me', warn: true } : { text: 'Safe unattended', warn: false }]
  if (item.priority !== 2) out.push({ text: item.priority === 1 ? 'High priority' : 'Low priority', warn: false })
  if (item.source === 'director-suggestion') out.push({ text: 'Suggested by Jarvis', warn: false })
  return out
}

export const badLine = (bad: number): string | null => (bad ? `${bad} ${bad === 1 ? 'line' : 'lines'} in todos.jsonl could not be read.` : null)
