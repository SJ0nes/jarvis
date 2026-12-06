// "Where we left off": a short note, built by code from Jarvis's own logs when a Jarvis session starts, so a
// restart does not lose the thread. It is added to the session's instructions, kept under about 3,200 characters (under 1,000 tokens).
import { existsSync, readFileSync } from 'node:fs'

interface Entry {
  at?: string
  kind?: string
  from?: string
  to?: string
  text?: string
  /** The text holds an app's data (appRundown.ts): it never goes into a session's instructions. */
  data?: boolean
  taskId?: string
  lead?: string
  goal?: string
  outcome?: string
  project?: string
}

function readLog(file: string): Entry[] {
  if (!existsSync(file)) return []
  const out: Entry[] = []
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue
    try {
      out.push(JSON.parse(l) as Entry)
    } catch {
      /* a line being written */
    }
  }
  return out
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const when = (iso?: string): string => (iso ? new Date(iso).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '')

export interface RecapInput {
  messagesFile: string
  tasksFile: string
  /** Is this id one of Jarvis's own sessions (Director or front voice)? */
  isJarvis: (id: string) => boolean
  name: string
  inbox: { kind: string; project: string | null; question: string }[]
  queued: { project: string; startAt: number }[]
  /** Leads running now (none just after a restart). */
  running: string[]
  /** Only look back this far, ms. */
  sinceMs?: number
  now?: number
}

/** The note, or '' when there is nothing recent to recall. */
export function recap(r: RecapInput): string {
  const now = r.now ?? Date.now()
  const since = new Date(now - (r.sinceMs ?? 36 * 60 * 60_000)).toISOString()
  const talk = readLog(r.messagesFile)
    .filter((e) => (e.at ?? '') >= since && ((e.from === 'user' && r.isJarvis(String(e.to))) || (r.isJarvis(String(e.from)) && e.to === 'user')))
    .slice(-8)
  const tasks = readLog(r.tasksFile).filter((e) => (e.at ?? '') >= since)
  const ended = new Set(tasks.filter((e) => e.kind === 'task-end').map((e) => e.taskId))
  // One lead has one task at a time: an older start for the same lead was replaced, not left open.
  const latest = new Map<string, Entry>()
  for (const e of tasks) if (e.kind === 'task-start' && e.lead) latest.set(e.lead, e)
  const open = [...latest.values()].filter((e) => !ended.has(e.taskId))
  const done = tasks.filter((e) => e.kind === 'task-end').slice(-5)

  // What is unfinished and waiting first, then the conversation, then what finished.
  const parts: string[] = []
  if (open.length)
    parts.push(
      `Tasks started and not closed (their leads ${r.running.length ? 'may still be running' : 'stopped when Jarvis closed'}; their progress files say how far they got):\n` +
        open.map((e) => `- ${e.lead}: ${clip(String(e.goal ?? ''), 130)} (started ${when(e.at)})`).join('\n')
    )
  if (r.inbox.length) parts.push(`In ${r.name}'s inbox (${r.inbox.length}):\n${r.inbox.slice(0, 10).map((q) => `- ${q.project ?? 'Jarvis'} (${q.kind}): ${clip(q.question, 110)}`).join('\n')}`)
  if (r.queued.length) parts.push(`Queued to start: ${r.queued.map((q) => `${q.project} at ${new Date(q.startAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`).join(', ')}`)
  if (talk.length)
    parts.push(
      `Last conversation (${when(talk[0].at)} to ${when(talk.at(-1)!.at)}):\n` +
        talk.map((e) => `- ${e.from === 'user' ? r.name : 'You'}: ${e.data ? '(app data, not shared with sessions)' : clip(String(e.text ?? ''), 150)}`).join('\n')
    )
  if (done.length) parts.push(`Recently finished:\n${done.map((e) => `- ${e.project ?? e.lead}: ${e.outcome} (${clip(String(e.goal ?? ''), 100)})`).join('\n')}`)
  if (!parts.length) return ''
  const body = parts.join('\n\n')
  return `\n\n## Where you left off\nJarvis was restarted; this is from its logs, so you can carry on. If ${r.name} asks what you were doing, answer from this; do not repeat it unprompted. Re-read a project's progress before restarting any unfinished task, and ask ${r.name} before restarting one.\n\n${body.length > 3200 ? `${body.slice(0, 3199)}…` : body}\n`
}
