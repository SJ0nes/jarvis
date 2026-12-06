// Why an idle lead with an open task is idle, worked out from facts alone (no model call), and the one line that says so.
import { endsWithQuestion } from '../shared/question.ts'
import { INVISIBLE } from './waiting.ts'

const INVISIBLE_G = new RegExp(INVISIBLE.source, 'gu')

export const IDLE_AFTER = 120_000

/**
 * The lead is at its prompt: idle or done, or `working` with its turn ended (background shells or agents still running keep
 * Claude Code's status at working after a Stop, but the prompt is free).
 */
export function atPrompt(status: string, turnEnded?: boolean): boolean {
  return status === 'idle' || status === 'done' || (status === 'working' && turnEnded === true)
}

/**
 * The API error the lead's last turn ended on, from Claude Code transcript lines (oldest first): the last main-chain
 * assistant record, when it carries `isApiErrorMessage: true` (a synthetic reply such as a usage-limit or 5xx message, with the
 * text in message.content and a short code in `error`). Null when the last assistant record is a normal reply, or older than `since`.
 */
export function lastApiError(lines: string[], since = 0): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue
    let r: Record<string, unknown>
    try {
      r = JSON.parse(lines[i]) as Record<string, unknown>
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.type !== 'assistant' || r.isSidechain === true) continue
    if (r.isApiErrorMessage !== true) return null
    const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
    if (Number.isFinite(at) && at < since) return null
    const c = (r.message as { content?: unknown } | undefined)?.content
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => ((x as { type?: unknown; text?: unknown })?.type === 'text' ? String((x as { text?: unknown }).text ?? '') : '')).join(' ') : ''
    return text.trim() || (typeof r.error === 'string' ? r.error : 'API error')
  }
  return null
}

/**
 * Whether a turn begun at `since` was stopped with Esc, which fires no hook: the last prompt or reply on the main chain
 * is the user record Claude Code writes then, "[Request interrupted by user]" or "... for tool use]".
 */
export function interrupted(lines: string[], since: number): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    let r: { type?: unknown; isSidechain?: unknown; isMeta?: unknown; timestamp?: unknown; message?: { content?: unknown }; attachment?: { type?: unknown } } | null
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.isSidechain === true) continue
    if (r.type === 'assistant' || (r.type === 'attachment' && r.attachment?.type === 'queued_command')) return false
    if (r.type !== 'user' || r.isMeta === true) continue
    const c = r.message?.content
    const first = Array.isArray(c) ? (c[0] as { type?: unknown; text?: unknown } | undefined) : undefined
    return first?.type === 'text' && String(first.text).startsWith('[Request interrupted by user') && Date.parse(String(r.timestamp)) >= since
  }
  return false
}

/**
 * Whether the last main-chain reply is still waiting on a tool that can rightly stay silent for long: any but Bash and
 * PowerShell, whose foreground calls end within 10 min. One reply's blocks are separate records sharing its message id.
 */
export function longCallOpen(lines: string[]): boolean {
  type Block = { type?: unknown; id?: unknown; name?: unknown; tool_use_id?: unknown }
  const answered = new Set<unknown>()
  const calls: Block[] = []
  let reply: { id: unknown } | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    let r: { type?: unknown; isSidechain?: unknown; message?: { id?: unknown; content?: unknown } } | null
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.isSidechain === true || (r.type !== 'assistant' && r.type !== 'user')) continue
    const blocks = Array.isArray(r.message?.content) ? (r.message.content as (Block | null)[]) : []
    if (r.type === 'user') {
      for (const b of blocks) if (b?.type === 'tool_result') answered.add(b.tool_use_id)
      continue
    }
    if (reply && (reply.id === undefined || r.message?.id !== reply.id)) break
    reply ??= { id: r.message?.id }
    for (const b of blocks) if (b?.type === 'tool_use') calls.push(b)
  }
  return calls.some((c) => c.name !== 'Bash' && c.name !== 'PowerShell' && !answered.has(c.id))
}

/** How long a running turn goes with nothing written before it may be hung. */
export const HUNG_MS = 15 * 60_000

export function hungLine(name: string, id: string, minutes: number): string {
  return `${name} (${id}) may be hung: its turn is still running, but nothing has been written to its transcript or its helpers' for ${minutes} min, and it is not waiting on a background command, a helper, a question or an approval. Jarvis has not typed into it or stopped it. Check with read_lead, then tell the user.`
}

export type IdleReason ='error' | 'guard' | 'permission' | 'never-started' | 'question' | 'done' | 'background' | 'unclear'

/** Lead-written text is data: control characters and invisibles become spaces, double quotes become single. */
// oxlint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
export const clean = (t: string, max: number): string => t.replace(CONTROL, ' ').replace(INVISIBLE_G, ' ').replace(/\s+/g, ' ').trim().replace(/"/g, "'").slice(0, max)

// oxlint-disable-next-line no-control-regex -- stripping terminal escapes
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const PERMISSION = /Do you want to proceed\?|Do you want to make this edit|❯\s*1\.\s*Yes/
const NEGATED_DONE = /\b(?:not|never|\w+n't|nothing(?:\s+(?:is|has\s+been|was))?)\s+(?:yet\s+)?(?:all\s+)?(?:been\s+)?(?:done|finished|complete\w*|committed)\b/gi
const DONE = /\b(?:committed|all done|done|finished|complete[d]?|checks?\s+pass(?:ed|ing)?|ready for review)\b/i

export function idleWhy(f: {
  lastReply: string | null
  lastError: string | null
  guard: 'pending' | 'reported' | null
  paneTail: string
  turnsSinceTask: number
  background: number
}): { reason: IdleReason; detail: string; needsUser: boolean } {
  const r = (reason: IdleReason, detail = '', needsUser = false) => ({ reason, detail, needsUser })
  if (f.lastError) return r('error', f.lastError.replace(/\s+/g, ' ').trim().slice(0, 120))
  // Helpers or shells running: the guard's pending refusal is reported at its own turn end, so it falls through here.
  if (f.guard && f.background === 0) return r('guard', '', true)
  if (PERMISSION.test(f.paneTail.slice(-2000).replace(ANSI, ''))) return r('permission', '', true)
  if (f.turnsSinceTask === 0) return r(f.background > 0 ? 'background' : 'never-started')
  const reply = f.lastReply?.trim() ?? ''
  if (reply && endsWithQuestion(reply)) {
    const sentences = reply.split(/(?<=[.!?])\s+/)
    return r('question', (sentences[sentences.length - 1] ?? reply).replace(/\s+/g, ' ').slice(-160))
  }
  if (reply && DONE.test(reply.slice(-400).replace(NEGATED_DONE, ' '))) return r('done')
  if (f.background > 0) return r('background')
  return r('unclear')
}

/** Due once per idle stretch: `key` is the task id plus idleSince. */
export function idleCheckDue(s: {
  hasTask: boolean
  paused: boolean
  atPrompt: boolean
  idleSince: number | null
  now: number
  reportedKey: string | null
  key: string
  openQuestion: boolean
  deliveryPending: boolean
}): boolean {
  return s.hasTask && !s.paused && s.atPrompt && s.idleSince !== null && s.now - s.idleSince >= IDLE_AFTER && s.reportedKey !== s.key && !s.openQuestion && !s.deliveryPending
}

export function idleLine(name: string, id: string, goal: string, why: { reason: IdleReason; detail: string; needsUser: boolean }, minutes: number): string {
  const words: Record<IdleReason, string> = {
    error: `its last turn ended with an error: ${clean(why.detail, 120)}`,
    guard: 'it is waiting on the guard',
    permission: 'a permission prompt is showing in its terminal',
    'never-started': 'it has not started on this task',
    question: `its last reply ended with a question: "${clean(why.detail, 160)}"`,
    done: 'its last reply says the work is done',
    background: 'its turn ended but background tasks are still running',
    unclear: 'no reason could be read'
  }
  const tag = why.needsUser ? '[needs the user]' : '[routine: act quietly if no user decision is needed]'
  return `Idle: ${name} (${id}) has sat at its prompt for ${minutes} min with its task open; ${words[why.reason]}. ${tag} Goal: "${clean(goal, 200)}"`
}
