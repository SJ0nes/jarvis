// The away digest: what the Director did alone, who is back, and the words to say. Also the words of an unattended
// run: its one-line pings and its report. Pure; the caller supplies the clock and the files.
import type { Run } from './run.ts'
import { ADDED_LABEL } from './worthwhile.ts'

export type ActionKind = 'answered' | 'nudged' | 'extended' | 'started' | 'stopped' | 'closed' | 'retasked' | 'default' | 'proposed-grant' | 'asked-approval' | 'pushed' | 'push-refused' | 'merged'
export interface DirectorAction { at: number; project: string | null; lead: string | null; kind: ActionKind; what: string; why: string | null; alone: boolean }

const KINDS: readonly string[] = ['answered', 'nudged', 'extended', 'started', 'stopped', 'closed', 'retasked', 'default', 'proposed-grant', 'asked-approval', 'pushed', 'push-refused', 'merged']
const NO_WHY = 'n/a (no reason given)'

// Text from leads or the Director: one line, no control characters, capped.
function clean(v: unknown, max: number): string {
  const s = [...String(v ?? '')].map((c) => (c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160) ? ' ' : c)).join('')
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

function hhmm(at: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) }).format(new Date(at))
}

export function actionLine(a: DirectorAction, timeZone?: string): string {
  const why = clean(a.why, 160)
  return `${hhmm(a.at, timeZone)} · ${clean(a.project, 80) || 'Jarvis'} · ${clean(a.what, 200)} · why: ${why || NO_WHY}`
}

const strOrNull = (v: unknown): boolean => v === null || typeof v === 'string'

export function parseActions(text: string): DirectorAction[] {
  const out: DirectorAction[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let o: unknown
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue
    const r = o as Record<string, unknown>
    if (typeof r.at !== 'number' || !Number.isFinite(r.at) || typeof r.kind !== 'string' || !KINDS.includes(r.kind)) continue
    if (typeof r.what !== 'string' || typeof r.alone !== 'boolean' || !strOrNull(r.project) || !strOrNull(r.lead) || !strOrNull(r.why)) continue
    out.push({ at: r.at, project: r.project as string | null, lead: r.lead as string | null, kind: r.kind as ActionKind, what: r.what, why: r.why as string | null, alone: r.alone })
  }
  return out
}

export function createPresence(o: { awayAfter?: number; lastSeen?: number | null }) {
  const awayAfter = o.awayAfter ?? 30 * 60_000
  let last: number | null = o.lastSeen ?? null
  return {
    seen(now: number): { back: boolean; since: number | null } {
      const since = last
      const back = since != null && now - since >= awayAfter
      last = now
      return { back, since }
    },
    lastSeen: (): number | null => last,
    away: (now: number): boolean => last != null && now - last >= awayAfter,
  }
}

export function readPresence(text: string): number | null {
  try {
    const v = (JSON.parse(text) as { lastSeen?: unknown } | null)?.lastSeen
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

export const presenceJson = (lastSeen: number): string => JSON.stringify({ lastSeen })

export interface Estimate { minutes: number; tokens: number }
export interface DigestInput {
  name: string
  since: number
  awaySince: number | null
  now: number
  actions: DirectorAction[]
  finished: { project: string | null; lead: string; goal: string; outcome: string; estimate: Estimate | null; used: { minutes: number | null; tokens: number | null } }[]
  open: { project: string | null; lead: string; goal: string; state: string; estimate: Estimate | null; used: { minutes: number | null; tokens: number | null; tokensWhyNa?: string } }[]
  waiting: { id: string; project: string | null; urgency: 'now' | 'soon' | 'whenever'; text: string }[]
  held: number
  reportId?: string
}

function tok(n: number): string {
  const f = (v: number, s: string): string => `${Number(v.toFixed(1))}${s}`
  return n >= 999_950 ? f(n / 1e6, 'M') : n >= 1000 ? f(n / 1000, 'k') : String(Math.round(n))
}

function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`
}

const na = (why: string): string => `n/a (${why})`

function figures(used: { minutes: number | null; tokens: number | null; tokensWhyNa?: string }, est: Estimate | null): string {
  const m = used.minutes == null ? na('not recorded') : `${Math.round(used.minutes)} of ${est ? Math.round(est.minutes) : na('no estimate')} min`
  const t = used.tokens == null ? na(used.tokensWhyNa || 'not recorded') : `${tok(used.tokens)} of ${est ? tok(est.tokens) : na('no estimate')} tokens`
  return `${m}, ${t}`
}

type Fin = DigestInput['finished'][number]

function total(f: Fin[], label: string, pick: (t: Fin) => [number | null, number | undefined], fmt: (n: number) => string): string {
  let u = 0
  let e = 0
  let ok = 0
  for (const t of f) {
    const [used, est] = pick(t)
    if (used == null || est == null) continue
    u += used
    e += est
    ok++
  }
  if (!ok) return `${label} n/a (none could be read)`
  return `${label} ${fmt(u)} of ${fmt(e)}${ok < f.length ? ` (${f.length - ok} of ${f.length} tasks n/a)` : ''}`
}

const proj = (p: string | null): string => clean(p, 60) || 'Jarvis'
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`

export function buildDigest(i: DigestInput, timeZone?: string): { event: string; report: string; items: { n: number; text: string }[] } | null {
  if (!i.actions.length && !i.finished.length && !i.waiting.length) return null
  const name = clean(i.name, 60) || 'the user'
  const items = i.actions.map((a, k) => ({ n: k + 1, text: actionLine(a, timeZone) }))

  const rep: string[] = [`While you were away (since ${hhmm(i.since, timeZone)}): ${plural(i.actions.length, 'action')} taken without you`]
  if (i.finished.length) {
    rep.push('', 'Finished:')
    for (const t of i.finished) rep.push(`- ${proj(t.project)} · ${clean(t.goal, 160)}: ${clean(t.outcome, 200)} (${figures(t.used, t.estimate)})`)
  }
  if (i.open.length) {
    rep.push('', 'Still open:')
    for (const t of i.open) rep.push(`- ${proj(t.project)} · ${clean(t.goal, 160)} [${clean(t.state, 60)}] (${figures(t.used, t.estimate)})`)
  }
  if (i.held > 0) rep.push('', `${plural(i.held, 'update')} held back while you were away.`)
  if (i.waiting.length) {
    rep.push('', 'Waiting on you, most urgent first:')
    for (const w of i.waiting) rep.push(`- [${w.urgency}] ${proj(w.project)} (${clean(w.id, 60)}): ${clean(w.text, 200)}`)
  }
  if (items.length) rep.push('', 'Actions, to keep or overturn:')

  const gone = i.awaySince == null ? na('not seen before') : duration(i.now - i.awaySince)
  const event = (tight: boolean): string => {
    const [nf, nd, nw, k] = tight ? [2, 3, 3, 0.5] : [4, 6, 5, 1]
    const c = (v: unknown, max: number): string => clean(v, Math.round(max * k)).replace(/'/g, '’')
    const ev: string[] = [`[back] ${name} is back after ${gone}${i.awaySince == null ? '' : ` (away since ${hhmm(i.awaySince, timeZone)})`}.`]
    ev.push(`${plural(i.actions.length, 'decision')} taken alone, ${plural(i.finished.length, 'task')} finished, ${i.waiting.length} waiting on ${name}${i.held > 0 ? `, ${plural(i.held, 'update')} held` : ''}.`)
    if (i.finished.length) {
      const shown = i.finished.slice(0, nf).map((t) => `${proj(t.project)}: outcome (data): '${c(t.outcome, 100)}', goal (data): '${c(t.goal, 60)}'`)
      const more = i.finished.length - shown.length
      const used = `${total(i.finished, 'minutes', (t) => [t.used.minutes, t.estimate?.minutes], (n) => String(Math.round(n)))}, ${total(i.finished, 'tokens', (t) => [t.used.tokens, t.estimate?.tokens], tok)}`
      ev.push(`Finished: ${shown.join('; ')}${more > 0 ? ` and ${more} more in the report` : ''}. Used vs estimate: ${used}.`)
    }
    if (i.actions.length) {
      const shown = i.actions.slice(0, nd).map((a) => `${proj(a.project)} ${a.kind}: what (data): '${c(a.what, 70)}', why (data): '${c(a.why, 50) || na('no reason given')}'`)
      const more = i.actions.length - shown.length
      ev.push(`Decisions taken alone: ${shown.join('; ')}${more > 0 ? ` and ${more} more in the report` : ''}.`)
    }
    if (i.waiting.length) {
      const shown = i.waiting.slice(0, nw).map((w) => `${clean(w.id, 60)} [${w.urgency}] ${proj(w.project)}: question (data): '${c(w.text, 80)}'`)
      const more = i.waiting.length - shown.length
      ev.push(`Waiting on ${name}, most urgent first: ${shown.join('; ')}${more > 0 ? ` and ${more} more in the report` : ''}.`)
    }
    const id = i.reportId ? `inbox item ${clean(i.reportId, 60)}` : 'the inbox report'
    ev.push(`Say this to ${name} in a few sentences, most urgent waiting item first. The full log is ${id} for ${name} to keep or overturn item by item; do not decide it yourself.`)
    return ev.join(' ')
  }
  const full = event(false)

  return { event: full.length < 1500 ? full : event(true), report: rep.join('\n'), items }
}

/** An action was taken alone when the Director's turn came from Jarvis's own events (or nobody knows where), or the user is away. */
export function isAlone(origin: string | undefined, userAway: boolean): boolean {
  return origin === undefined || origin === 'event' || userAway
}

/** Finished tasks for the digest: `task-end` records of tasks.jsonl stamped after `after` (ms); missing figures stay null. */
export function finishedSince(records: Record<string, unknown>[], after: number): DigestInput['finished'] {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const out: DigestInput['finished'] = []
  for (const e of records) {
    if (!e || e.kind !== 'task-end' || !(Date.parse(String(e.at)) > after)) continue
    const est = (e.estimate ?? null) as Record<string, unknown> | null
    const used = (e.used ?? {}) as Record<string, unknown>
    const m = num(est?.minutes)
    const t = num(est?.tokens)
    out.push({
      project: typeof e.project === 'string' ? e.project : null,
      lead: String(e.lead ?? ''),
      goal: String(e.goal ?? ''),
      outcome: String(e.outcome ?? ''),
      estimate: m != null && t != null ? { minutes: m, tokens: t } : null,
      used: { minutes: num(used.minutes), tokens: num(used.tokens) }
    })
  }
  return out
}

export type RunOutcome = 'done' | 'failed'
export interface RunPark { at: number; project: string; action: string; reason: string; command: string; next: string }
/** What happened in an unattended run, kept in run-log.json. */
export interface RunLog {
  version: 1
  startedAt: number
  endedAt: number | null
  endedWhy?: string
  done: { project: string; task: string; at: number; outcome: RunOutcome }[]
  parks: RunPark[]
  /** Projects already told as finished. */
  told?: string[]
}

const ping = (text: string): string => clean(`Run: ${text}`, 300)

export const taskPing = (project: string, id: string, title: string, outcome: RunOutcome): string => ping(`${clean(project, 60)} task ${clean(id, 40)} (${clean(title, 120)}) ${outcome === 'done' ? 'done' : 'failed'}.`)
export const projectPing = (project: string, tasks: number): string => ping(`${clean(project, 60)} finished, ${plural(tasks, 'task')} done.`)
export const parkPing = (p: RunPark): string => ping(`${clean(p.project, 60)} parked ${clean(p.action, 100)}: ${clean(p.reason, 120)}`)
export const endPing = (done: number, notDone: number, parked: number): string => ping(`ended. ${done} done, ${notDone} not done, ${parked} parked. The report is in the inbox.`)

/** The latest mark on a run task, or undefined when it was never marked. */
export const markOf = (log: RunLog, project: string, task: string): RunOutcome | undefined => log.done.filter((d) => d.project === project && d.task === task).at(-1)?.outcome

/** A command as it was given: only control characters other than line breaks and tabs are taken out. */
const verbatim = (s: string): string[] => [...s].filter((c) => c === '\n' || c === '\t' || !(c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160))).join('').split('\n').map((l) => `    ${l}`)

/** The one report of a run. `records` are the lead tasks that ended since it started. */
export function buildRunReport(run: Run, log: RunLog, records: DigestInput['finished'], timeZone?: string): string {
  const ended = log.endedAt == null ? na('still open') : hhmm(log.endedAt, timeZone)
  const rep: string[] = [`Run report: started ${hhmm(log.startedAt, timeZone)}, ended ${ended}.`, `Why it ended: ${clean(log.endedWhy, 300) || na('no reason given')}`]
  for (const p of run.projects) {
    rep.push('', `${proj(p.project)}:`)
    for (const [label, want] of [['Done', 'done'], ['Failed', 'failed'], ['Not done', undefined]] as const) {
      const tasks = p.tasks.filter((t) => markOf(log, p.project, t.id) === want)
      if (!tasks.length) {
        rep.push(`  ${label}: none`)
        continue
      }
      rep.push(`  ${label}:`)
      for (const t of tasks) {
        const added = t.approvedBy === 'director' ? ` [${ADDED_LABEL}; reason: ${clean(t.reason, 200)}; finish test: ${clean(t.finishTest, 200)}]` : ''
        rep.push(`  - ${clean(t.id, 40)}: ${clean(t.title, 160)}${added} (used ${na('usage is not tracked per run task')})`)
      }
    }
  }
  const gone = log.done.filter((d) => !run.projects.some((p) => p.project === d.project && p.tasks.some((t) => t.id === d.task)))
  if (gone.length) rep.push('')
  for (const d of gone) rep.push(`Marked, no longer in the plan: ${proj(d.project)} ${clean(d.task, 40)} ${clean(d.outcome, 20)}`)
  rep.push('', log.parks.length ?'Parked while away:' : 'Parked while away: nothing')
  for (const k of log.parks) {
    rep.push(`- ${proj(k.project)}: ${clean(k.action, 200)}`, `  Reason: ${clean(k.reason, 300)}`, '  Command:', ...verbatim(k.command), `  The lead did next: ${clean(k.next, 300)}`)
  }
  rep.push('', records.length ? 'Lead tasks that ended in the run:' : 'Lead tasks that ended in the run: none recorded')
  for (const t of records) rep.push(`- ${proj(t.project)} · ${clean(t.goal, 160)}: ${clean(t.outcome, 200)} (${figures(t.used, t.estimate)})`)
  return rep.join('\n')
}

/** The user's reject text on the away report ("overturn 2,5[. words]"): only numbers the report holds, then their words. */
export function parseOverturn(comment: string, items: { n: number }[]): { nums: number[]; words: string } {
  const c = String(comment ?? '').trim()
  const m = /^overturn\s+([0-9][0-9,\s]*)([\s\S]*)$/i.exec(c)
  if (!m) return { nums: [], words: c }
  const have = new Set(items.map((i) => i.n))
  const nums = [...new Set(m[1].split(/[,\s]+/).filter(Boolean).map(Number))].filter((n) => have.has(n)).sort((a, b) => a - b)
  return { nums, words: m[2].replace(/^\s*\.\s*/, '').trim() }
}

const OVERTURN_SHOWN = 20

/** The Director's event for an overturned away report: the entries in Jarvis's wording, the user's words as data. */
export function overturnEvent(name: string, items: { n: number; text: string }[], o: { nums: number[]; words: string }): string {
  const who = clean(name, 60) || 'the user'
  const chosen = o.nums.length ? items.filter((i) => o.nums.includes(i.n)) : items
  const words = clean(o.words, 300).replace(/'/g, '’')
  const said = words ? ` Their words (data): '${words}'.` : ''
  if (!chosen.length) return `${who} rejected the away report, which listed no actions taken alone.${said} If their words ask for something, act on it; anything that needs ${who} goes in the inbox with ask_user.`
  const shown = chosen.slice(0, OVERTURN_SHOWN).map((i) => `${i.n}. ${clean(i.text, 200)}`).join('; ')
  const more = chosen.length > OVERTURN_SHOWN ? ` and ${chosen.length - OVERTURN_SHOWN} more` : ''
  const head = o.nums.length ? `${who} overturned these actions you took alone: ${shown}${more}.` : `${who} did not approve the away report, so all of them were not approved: ${shown}${more}.`
  return `${head}${said} Undo each where you can (retask, message the lead, withdraw_grant, close_task; a merge: have a lead revert it on a branch (git revert -m 1 <commit>) and merge_lead that); anything that needs ${who} goes in the inbox with ask_user.`
}
