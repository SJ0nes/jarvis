// Confirming that a goal or message typed into a lead was really picked up, judged by what the lead's transcript
// holds, plus the resend ladder (Enter again, type again, tell the user). Pure: core supplies the facts and acts.

export const ENTER_AFTER_MS = 40_000
export const RESEND_AFTER_MS = 75_000
export const REPORT_AFTER_MS = 120_000

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * The prompt starts with the first 80 characters of what was sent. A slash command never counts. Claude Code can wrap a
 * long typed text in several <pasted_content> blocks, split anywhere, so a wrapped prompt is compared without whitespace.
 */
export function delivered(sent: string, prompt: string): boolean {
  const wrapped = /^\s*<pasted_content\b/.test(prompt)
  const norm = wrapped ? (s: string): string => s.replace(/\s+/g, '') : squash
  const p = norm(wrapped ? prompt.replace(/<\/?pasted_content\b[^>]*>/g, '') : prompt)
  if (p.startsWith('/')) return false
  const head = norm(squash(sent).slice(0, 80))
  return head.length > 0 && p.startsWith(head)
}

type Rec = {
  type?: unknown
  subtype?: unknown
  isSidechain?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  isApiErrorMessage?: unknown
  timestamp?: unknown
  message?: { model?: unknown; content?: unknown; stop_reason?: unknown }
  attachment?: { type?: unknown; commandMode?: unknown }
}

/** A prompt record on the main chain: a task notification (the lead waking itself) or any other prompt. */
function promptKind(r: Rec): 'notification' | 'prompt' | null {
  if (r.type === 'attachment' && r.attachment?.type === 'queued_command') return r.attachment.commandMode === 'task-notification' ? 'notification' : 'prompt'
  if (r.type !== 'user') return null
  const c = r.message?.content
  if (typeof c === 'string' && c.trimStart().startsWith('<task-notification>')) return 'notification'
  if (r.isMeta === true || r.isCompactSummary === true) return null
  return typeof c === 'string' || (Array.isArray(c) && c.some((i) => (i as { type?: unknown } | null)?.type === 'text')) ? 'prompt' : null
}

function mainRecords(lines: string[]): Rec[] {
  const out: Rec[] = []
  for (const raw of lines) {
    try {
      const r = JSON.parse(raw) as Rec | null
      if (r && typeof r === 'object' && r.isSidechain !== true) out.push(r)
    } catch {
      /* not a record */
    }
  }
  return out
}

/**
 * What has been read about the turns around the time of sending. `turn`: the turn going on then was answered, is a
 * self-woken one still unanswered, or is unknown (its start was not read). `worked` stays null until it is settled.
 */
export type Scan = { turn: 'answered' | 'unanswered' | 'unknown'; worked: boolean | null; prompted: boolean }

/** `cut`: the lines to come do not start at the start of the transcript. */
export const newScan = (cut = false): Scan => ({ turn: cut ? 'unknown' : 'answered', worked: null, prompted: false })

/** Reads the next lines of a transcript into a scan; fed in pieces, it ends where one read of the whole would. */
export function scanSince(scan: Scan, lines: string[], since: number): Scan {
  let { turn, worked, prompted } = scan
  for (const r of mainRecords(lines)) {
    const at = Date.parse(String(r.timestamp))
    const kind = promptKind(r)
    if (!(at >= since)) {
      if (kind) turn = kind === 'notification' ? 'unanswered' : 'answered'
      else if ((r.type === 'assistant' && r.message?.stop_reason === 'end_turn') || (r.type === 'system' && r.subtype === 'turn_duration')) turn = 'answered'
      continue
    }
    if (kind === 'notification') worked ??= false
    else if (kind === 'prompt') {
      prompted = true
      if (turn === 'unknown') turn = 'answered'
    } else if (turn !== 'unknown' && r.type === 'assistant' && r.isApiErrorMessage !== true && r.message?.model !== '<synthetic>') worked ??= turn === 'answered'
  }
  return { turn, worked, prompted }
}

/**
 * Whether the transcript lines hold a real main-chain assistant record from `since` on: the lead has done work since then.
 * A task notification (an old helper or background command finishing) wakes a lead by itself, so work that follows one,
 * with none counted before it, says nothing about what was sent. That includes one from before `since` whose turn had
 * not ended by then. With `cut` and no turn boundary before `since`, work counts only once a prompt has arrived.
 */
export function workedSince(lines: string[], since: number, cut = false): boolean {
  return scanSince(newScan(cut), lines, since).worked === true
}

/** Whether a prompt that is not a task notification arrived from `since` on: someone, not the lead itself, started a turn. */
export function promptedSince(lines: string[], since: number): boolean {
  return scanSince(newScan(), lines, since).prompted
}

/**
 * Scans Claude Code transcript lines for the sent text arriving as a user prompt after `sentAt`. Two shapes count:
 * `{type:'user', message:{content: string | [{type:'text', text}]}}`, and a message typed mid-turn, which Claude Code
 * writes as `{type:'attachment', attachment:{type:'queued_command', prompt, commandMode:'prompt'}}`
 * (task notifications use commandMode 'task-notification' and are skipped).
 */
export function deliveredInTranscript(lines: string[], sent: string, sentAt: number): boolean {
  for (const raw of lines) {
    if (!raw.trim()) continue
    let r: Record<string, unknown>
    try {
      r = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.isMeta === true) continue
    const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
    if (!Number.isFinite(at) || at < sentAt - 1000) continue
    const texts: string[] = []
    if (r.type === 'user') {
      const c = (r.message as { content?: unknown } | undefined)?.content
      if (typeof c === 'string') texts.push(c)
      else if (Array.isArray(c)) for (const i of c) if (i && (i as { type?: unknown }).type === 'text' && typeof (i as { text?: unknown }).text === 'string') texts.push((i as { text: string }).text)
    } else if (r.type === 'attachment') {
      const a = r.attachment as { type?: unknown; prompt?: unknown; commandMode?: unknown } | undefined
      if (a?.type === 'queued_command' && typeof a.prompt === 'string' && (a.commandMode === undefined || a.commandMode === 'prompt')) texts.push(a.prompt)
    }
    for (const t of texts) if (!t.includes('<command-name>') && delivered(sent, t)) return true
  }
  return false
}

/** `waited`: time at the prompt banked before the turns the lead has since woken itself for. */
export type GoalWatch = { text: string; sentAt: number; promptSince: number | null; step: 0 | 1 | 2 | 3; waited?: number }

/** The longest a report is held back, from sending, because something is still running in the lead. */
export const HOLD_REPORT_MS = 15 * 60_000

/**
 * One look at an unconfirmed goal. The clock runs only while the lead sits at its prompt: a message typed mid-turn is queued.
 * `holdReport` puts off the report alone, never the Enter or the retype, and only until HOLD_REPORT_MS after sending.
 * A turn that is `selfWoken` stops the clock and keeps what it had counted; any other turn starts it again.
 */
export function stepGoalWatch(w: GoalWatch, atPrompt: boolean, now: number, holdReport = false, selfWoken = false): { w: GoalWatch; action: 'none' | 'enter' | 'resend' | 'report' } {
  if (!atPrompt) {
    const waited = selfWoken ? (w.waited ?? 0) + (w.promptSince === null ? 0 : Math.max(0, now - w.promptSince)) : 0
    return { w: w.promptSince === null && waited === (w.waited ?? 0) ? w : { ...w, promptSince: null, waited }, action: 'none' }
  }
  const since = w.promptSince ?? Math.max(w.sentAt, now)
  const next: GoalWatch = { ...w, promptSince: since }
  const elapsed = (w.waited ?? 0) + now - since
  if (w.step === 0 && elapsed >= ENTER_AFTER_MS) return { w: { ...next, step: 1 }, action: 'enter' }
  if (w.step === 1 && elapsed >= RESEND_AFTER_MS) return { w: { ...next, step: 2 }, action: 'resend' }
  if (w.step === 2 && elapsed >= REPORT_AFTER_MS && !(holdReport && now - w.sentAt < HOLD_REPORT_MS)) return { w: { ...next, step: 3 }, action: 'report' }
  return { w: next, action: 'none' }
}

/** In an unattended run, how long a turn goes with nothing written before it is stopped: just over Bash's 10 min foreground maximum. */
export const RUN_HUNG_MS = 11 * 60_000
/** How long the Escape has to show in the transcript. */
export const ESC_TAKE_MS = 60_000

/**
 * The one restart a task gets. `turn` is when the stopped turn started; `minutes` how long nothing had been written.
 * 'escaped': Escape sent, not yet seen. 'used': nothing pending, the restart is spent. 'told': the Director has it.
 */
export interface HungRestart { taskId: string; run: string; turn: number; escAt: number; minutes: number; step: 'escaped' | 'used' | 'told' }

export type HungAction = 'none' | 'escape' | 'carry-on' | 'drop' | 'not-taken' | 'hung-again'

/**
 * One look at a working lead. `s` is its task's restart, if it has had one. `allowed`: a run is open with its project
 * in it and nothing (pause, hold, budget) stands in the way. 'drop' ends a pending Escape with nothing typed.
 */
export function stepHungRestart(s: HungRestart | undefined, look: { now: number; turn: number; allowed: boolean; quietMs: number; interrupted: boolean }): HungAction {
  if (s?.step === 'escaped') {
    if (look.turn !== s.turn) return 'drop'
    if (look.interrupted) return look.allowed ? 'carry-on' : 'drop'
    return look.now - s.escAt >= ESC_TAKE_MS ? 'not-taken' : 'none'
  }
  if (s?.step === 'told' || look.interrupted || !look.allowed || look.quietMs < RUN_HUNG_MS) return 'none'
  return s ? 'hung-again' : 'escape'
}

export const carryOnMessage = (minutes: number): string =>
  `Nothing was written for ${minutes} min, so Jarvis stopped that turn. Carry on from where you stopped; check what the last command did before running it again.`

/** What the Director is told when the one restart did not get a hung lead going. */
export function hungRestartLine(name: string, id: string, why: 'not-taken' | 'hung-again' | 'not-sent', minutes: number): string {
  const what = {
    'not-taken': `hung: nothing was written for ${minutes} min, and the Escape Jarvis sent had not stopped the turn after ${ESC_TAKE_MS / 1000} s`,
    'hung-again': `hung again on the same task: nothing written for ${minutes} min, after Jarvis had already restarted it once`,
    'not-sent': `hung: Jarvis stopped its turn after ${minutes} min with nothing written, but the message to carry on could not be typed`
  }[why]
  return `${name} (${id}) ${what}. Jarvis will not restart it again on this task. Check with read_lead, then tell the user.`
}

export function undeliveredLine(name: string, id: string, kind: 'goal' | 'message', minutes: number, stillRunning = false): string {
  if (stillRunning) return `${name} (${id}): the ${kind} it was sent ${minutes} min ago may not have reached it (nothing shows it was picked up, even after Enter was pressed again and it was typed again), and something is still running there. Check with read_lead, then tell the user if it did not arrive.`
  return `${name} (${id}) has not picked up the ${kind} it was sent ${minutes} min ago, even after Enter was pressed again and it was typed again. Tell the user now and offer to stop and restart it.`
}
