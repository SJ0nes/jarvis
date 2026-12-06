// The weekly wording review (plan, "Staying on track"): Jarvis's code gathers a week of tasks into one short digest,
// each with the words that started it, its estimate against what it used and how it ended, and the Director reads
// that once a week to suggest better wording. Code does the gathering, so the review costs one Director turn.
import { existsSync, readFileSync } from 'node:fs'

interface Entry {
  at?: string
  kind?: string
  from?: string
  to?: string
  text?: string
  /** The line holds an app's data: never given to a model. */
  data?: boolean
  taskId?: string
  lead?: string
  goal?: string
  outcome?: string
  project?: string
  model?: string
  effort?: string
  what?: string
  estimate?: { minutes: number; tokens: number }
  used?: { minutes: number; tokens: number }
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

export interface DigestInput {
  messagesFile: string
  tasksFile: string
  sinceMs: number
  /** Is this id one of Jarvis's own sessions (Director or front voice)? */
  isJarvis: (id: string) => boolean
  name: string
  maxChars?: number
}

/** The week's tasks as a digest, or '' when there were none. */
export function wordingDigest(d: DigestInput): string {
  const since = new Date(d.sinceMs).toISOString()
  const msgs = readLog(d.messagesFile).filter((e) => (e.at ?? '') >= since)
  const tasks = readLog(d.tasksFile).filter((e) => (e.at ?? '') >= since)
  const starts = tasks.filter((e) => e.kind === 'task-start')
  if (!starts.length) return ''
  const lines = starts.map((s, i) => {
    const end = tasks.find((e) => e.kind === 'task-end' && e.taskId === s.taskId)
    const flags = tasks.filter((e) => e.taskId === s.taskId && (e.kind === 'task-over-budget' || e.kind === 'task-near-budget')).map((e) => `${e.kind === 'task-over-budget' ? 'over' : 'near'} ${e.what} budget`)
    // The user's last words to Jarvis before the task started: what Jarvis was asked.
    const asked = [...msgs].reverse().find((m) => m.from === 'user' && !m.data && d.isJarvis(String(m.to)) && (m.at ?? '') <= (s.at ?? '') && Date.parse(s.at ?? '') - Date.parse(m.at ?? '') < 30 * 60_000)
    const result = end
      ? `${end.outcome}; estimated ${s.estimate?.minutes} min / ${s.estimate?.tokens} tokens, used ${end.used?.minutes} min / ${end.used?.tokens} tokens`
      : 'not closed'
    return [
      `${i + 1}. ${s.lead} (${s.model ?? '?'}, ${s.effort ?? '?'}) — ${result}${flags.length ? `; ${flags.join(', ')}` : ''}`,
      asked ? `   ${d.name} said: "${clip(String(asked.text ?? ''), 220)}"` : `   ${d.name} said: n/a (no message just before it)`,
      `   Jarvis's goal to the lead: "${clip(String(s.goal ?? ''), 360)}"`
    ].join('\n')
  })
  const body = lines.join('\n')
  const max = d.maxChars ?? 9000
  return body.length > max ? `${body.slice(0, max - 1)}…` : body
}

/** The message that asks the Director for the review. */
export function reviewRequest(digest: string, name: string): string {
  return [
    `[Weekly wording review] Here are this week's tasks: what ${name} said, the goal you gave each lead, and how each one went.`,
    'Find the wordings that came before tasks going wrong (over budget, redirected, stopped, failed, not closed, big misses on the estimate), and those that went well.',
    `Suggest at most five concrete changes: to how ${name} might phrase asks, to how you write goals for leads, or to the Director, lead or front-voice instructions. With only a few tasks, say so and keep to clear failures rather than patterns.`,
    `Put the whole review in ${name}'s inbox with file_report (project "Jarvis") and reply only "ok": say nothing aloud.`,
    '',
    digest
  ].join('\n')
}
