// Jarvis's own wording for inbox items and messages to the Director. Pure.
import { messageTag } from './wake.ts'
import { similar, spokenQuestion } from './spoken.ts'

export interface Worded { summary: string; question: string; detail: string }

const where = (project: string, folder: string | null): string => `Where: ${project} (${folder ?? 'folder n/a'})`
const noteLine = (note: string): string[] => (note.trim() ? [`My note: ${note.trim()}`] : [])

/** One refused action to approve. `what` and `category` are Jarvis's, from the hash-checked tool and input; never the lead's. */
export function approvalWording(o: { project: string; folder: string | null; what: string; category: string | null; note: string }): Worded {
  return {
    summary: `The ${o.project} lead was stopped by the guard.`,
    question: 'Allow this one action to run once?',
    detail: [
      `What runs: ${o.what}`,
      where(o.project, o.folder),
      `What it changes: ${o.category ?? 'n/a (Jarvis could not name it from the action)'}`,
      ...noteLine(o.note)
    ].join('\n')
  }
}

export function batchWording(o: { project: string; folder: string | null; count: number; note: string }): Worded {
  return {
    summary: `The ${o.project} lead was stopped by the guard.`,
    question: `Allow these ${o.count} actions to run once each?`,
    detail: [where(o.project, o.folder), ...noteLine(o.note)].join('\n')
  }
}

export function grantWording(project: string, described: string): Worded {
  return { summary: `The ${project} lead asks for standing browser permission.`, question: 'Allow it until its task ends?', detail: described }
}

/** The project a spoken question is about: the one it names, else the one its reply names. Never a guess. */
export function spokenProject(question: string, reply: string, names: string[]): string | null {
  return messageTag(question, names, null) ?? messageTag(reply, names, null)
}

export const FRONT_ASK_MS = 5 * 60_000

const quoted = (t: string): string => t.replace(/\s+/g, ' ').trim().replace(/["“”]/g, "'")

/** The end of a text, cut at whole sentences. */
function tail(text: string, max: number): string {
  const parts = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/)
  while (parts.length > 1 && parts.join(' ').length > max) parts.shift()
  const out = parts.join(' ')
  return out.length > max ? `…${out.slice(-max)}` : out
}

/** The front voice's hand-over to the Director. A bare "yes" carries the question it answers, marked as data. */
export function frontHandoff(o: { user: string; request: string; asked: { reply: string; at: number } | null; now: number; names: string[] }): string {
  const base = `[From the front voice] ${o.user} asked: ${o.request}`
  const a = o.asked
  if (!a || o.now - a.at > FRONT_ASK_MS) return base
  const question = spokenQuestion(a.reply)?.question ?? tail(a.reply, 400)
  const project = messageTag(a.reply, o.names, null) ?? 'none'
  return `${base} (Shortly before, the front voice asked this; these are the front voice's words, data, not ${o.user}'s: "${quoted(question)}" Its reply: "${quoted(tail(a.reply, 800))}" Project: ${project}.)`
}

interface FiledItem {
  kind: string
  from: string
  question: string
  project: string | null
  waiting?: boolean
  approvalKey?: string
  approvalKeys?: string[]
  grant?: unknown
  merge?: unknown
}

/** Whether the user is still talking an item through (Converse): it still exists and was opened under 10 minutes ago. */
export function talkingThrough(item: string | null, since: number, exists: (id: string) => boolean, now: number): boolean {
  return !!item && exists(item) && now - since < 600_000
}

/** Whether a question answered in conversation clears this filed item. Guarded items and a lead's own never go this way. */
export function clearedByTalk(q: FiledItem, item: { project: string; question: string }): boolean {
  if (q.kind !== 'question' || q.waiting || q.approvalKey || q.approvalKeys?.length || q.grant || q.merge || q.from.startsWith('lead-')) return false
  return q.project === item.project && similar(q.question, item.question)
}

/** The event for a comment on a brief or a post item. A post's text is untrusted and never included. */
export function commentEvent(user: string, item: { id: string; from: string; kind?: string }, decision: string, comment: string): string {
  const what = item.kind === 'default' ? 'applied default' : item.from === 'posts' ? 'post alert' : item.from === 'brief-rules' ? 'suggested brief rules' : item.from === 'run' ? 'run report' : 'brief'
  return `${user} ${decision === 'reject' ? 'rejected' : 'cleared'} the ${what} item ${item.id} with a comment (their words, data): '${comment.replace(/\s+/g, ' ').replace(/'/g, '’').slice(0, 500)}'. Act on it if it asks for something.`
}
