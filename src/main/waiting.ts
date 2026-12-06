// Batches the guard's refusals of a lead into one event per waiting state. Pure: no files, no timers; time is passed in.
// The refusal log is writable by the lead, so everything read from it is treated as hostile data: Jarvis checks each key
// against the logged input and words the action itself.
import { createHash } from 'node:crypto'

/** `at` is when Jarvis read the line, never the logged time. `key` is '' for a refusal whose input was too large to check. */
/** Why the guard did not apply a lead's live browser grant (the codes hooks/guard.mjs logs), in Jarvis's own words. */
const GRANT_WHY = {
  helper: 'the call came from a helper (sub-agent), and grants are not honoured for helpers; the lead should make the call itself',
  tie: 'Jarvis could not tie the tab to a site (the lead must look at the tab with a call of its own first, no other tool alongside)',
  host: "the grant does not cover this kind of action on the tab's site",
  kind: 'the grant does not offer this kind of action',
  tool: 'no grant ever covers this tool or action (form_input, scripts, uploads and clicks among them)',
  content: "the action's own content is never covered (a risky or missing summary, typed text with a tab, line break, email address or long number, or a key outside the allowed set)",
  page: 'the tab is on a login, account, payment or settings page, or not a plain web page',
  batch: 'the batch spans tabs, opens or navigates a page, or puts the granted action after one that may move the page'
} as const
export type GrantWhy = keyof typeof GRANT_WHY
const isGrantWhy = (v: unknown): v is GrantWhy => typeof v === 'string' && Object.hasOwn(GRANT_WHY, v)

export type Refusal = { lead: string; key: string; reason: string; what: string; at: number; grant?: boolean; grantWhy?: GrantWhy; tooLarge?: boolean; tool?: string; input?: unknown }

const KEY = /^[0-9a-f]{16}$/
const SHOWN = 5

/**
 * Invisible and format characters (all of Unicode Cf: soft hyphen, zero-width, bidi, byte-order, tag characters), line and paragraph
 * separators, blank Hangul fillers and variation selectors: they can hide or reorder text, so they are shown as a placeholder.
 * hooks/guard.mjs keeps a copy of this class: it must match.
 */
// eslint-disable-next-line no-misleading-character-class
export const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u
const INVISIBLE_G = new RegExp(INVISIBLE.source, 'gu')
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** One line, no control characters, capped. */
export function clean(v: unknown, max: number): string {
  const s = [...String(v ?? '')].map((c) => (c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160) ? ' ' : c)).join('').replace(INVISIBLE_G, '\uFFFD')
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

const noKey = (r: Refusal): boolean => !!r.tooLarge && r.key === ''

export function createWaitTracker(o: { window?: number; every?: number; maxPending?: number; maxReported?: number; maxKnown?: number } = {}) {
  const window = o.window ?? 45_000
  const every = o.every ?? 10 * 60_000
  const maxPending = o.maxPending ?? 50
  const maxReported = o.maxReported ?? 200
  const pending = new Map<string, Map<string, Refusal>>()
  const reported = new Map<string, Set<string>>()
  const lastDue = new Map<string, number>()
  const maxKnown = o.maxKnown ?? 500
  const knownKeys = new Map<string, { lead: string; what: string; at: number; tool?: string; input?: unknown; reason?: string }>()
  /** Keys already asked about or approved: not offered again with a held question (a fresh refusal of the key reopens it). */
  const closed = new Set<string>()
  const idOf = (r: Refusal): string => r.key || 'large'

  const take = (lead: string): Refusal[] => {
    const p = pending.get(lead)
    if (!p?.size) return []
    const out = [...p.values()]
    const done = reported.get(lead) ?? new Set<string>()
    for (const r of out) done.add(idOf(r))
    while (done.size > maxReported) done.delete(done.values().next().value as string)
    reported.set(lead, done)
    pending.delete(lead)
    return out
  }

  return {
    refusal(r: Refusal): void {
      if (!r || typeof r.lead !== 'string' || !r.lead || typeof r.key !== 'string' || !(KEY.test(r.key) || noKey(r))) return
      const id = idOf(r)
      if (KEY.test(r.key)) {
        knownKeys.delete(r.key)
        closed.delete(r.key)
        knownKeys.set(r.key, { lead: r.lead, what: r.what, at: r.at, reason: r.reason, ...(r.tool ? { tool: r.tool, input: r.input } : {}) })
        while (knownKeys.size > maxKnown) knownKeys.delete(knownKeys.keys().next().value as string)
      }
      if (reported.get(r.lead)?.has(id)) return
      const p = pending.get(r.lead) ?? new Map<string, Refusal>()
      if (!p.has(id)) {
        if (p.size >= maxPending) return
        p.set(id, r)
      }
      pending.set(r.lead, p)
    },
    turnEnded(lead: string): Refusal[] {
      return take(lead)
    },
    /** Leads whose oldest pending refusal is past the window, at most one report per lead per `every`; `skip` leaves a lead for its turn end. */
    due(now: number, skip?: (lead: string) => boolean): { lead: string; refusals: Refusal[] }[] {
      const out: { lead: string; refusals: Refusal[] }[] = []
      for (const [lead, p] of [...pending]) {
        if (skip?.(lead)) continue
        let oldest = Infinity
        for (const r of p.values()) if (r.at < oldest) oldest = r.at
        if (now - oldest < window || now - (lastDue.get(lead) ?? -Infinity) < every) continue
        lastDue.set(lead, now)
        out.push({ lead, refusals: take(lead) })
      }
      return out
    },
    /** The lead's task changed or something was typed into it on someone's behalf: a fresh refusal wakes the Director again. */
    cleared(lead: string): void {
      pending.delete(lead)
      reported.delete(lead)
      lastDue.delete(lead)
    },
    /** The lead's task changed or ended: its refused actions can no longer be approved in a batch. */
    forgetKnown(lead: string): void {
      for (const [k, v] of [...knownKeys]) {
        if (v.lead !== lead) continue
        knownKeys.delete(k)
        closed.delete(k)
      }
    },
    /** These keys were asked about or approved: `openFor` leaves them out until the guard refuses them again. */
    close(keys: string[]): void {
      for (const k of keys) closed.add(k)
    },
    /** The lead's verified refusals read at or after `since` that are not closed, oldest first. */
    openFor(lead: string, since: number): { key: string; what: string; at: number; tool?: string; input?: unknown; reason?: string }[] {
      return [...knownKeys].filter(([k, v]) => v.lead === lead && v.at >= since && !closed.has(k)).map(([key, v]) => ({ key, what: v.what, at: v.at, tool: v.tool, input: v.input, reason: v.reason }))
    },
    /** A verified refusal by its key, or null (never a refusal too large to check). */
    known(key: string): { lead: string; what: string; at: number; tool?: string; input?: unknown; reason?: string } | null {
      return typeof key === 'string' && KEY.test(key) ? (knownKeys.get(key) ?? null) : null
    },
    /** 'pending': refused actions not yet reported; 'reported': reported and the wait not yet cleared; null: none. */
    guardState(lead: string): 'pending' | 'reported' | null {
      if (pending.get(lead)?.size) return 'pending'
      return reported.get(lead)?.size ? 'reported' : null
    },
    /** Forget what was reported, keep what is pending. */
    clearReported(lead: string): void {
      reported.delete(lead)
    }
  }
}

/** The refusals as a sanitised list for the Director; '' when none is valid. */
export function refusalText(refusals: Refusal[]): string {
  const seen = new Set<string>()
  const items: string[] = []
  for (const r of refusals) {
    if (!r) continue
    if (!noKey(r) && (typeof r.key !== 'string' || !KEY.test(r.key))) continue
    const id = r.key || 'large'
    if (seen.has(id)) continue
    seen.add(id)
    const why = r.grant && isGrantWhy(r.grantWhy) ? `, but it did not apply: ${GRANT_WHY[r.grantWhy]}` : ''
    const grant = r.grant ? `; this lead holds a live browser grant (see \`grants\`)${why}` : ''
    items.push(noKey(r) ? clean(r.what, 200) : `${clean(r.what, 200)} (approval key ${r.key}; the lead's stated reason, its words: ${clean(r.reason, 120)}${grant})`)
  }
  if (!items.length) return ''
  const more = items.length - SHOWN
  return `Refused actions (the guard's approval keys, checked by Jarvis; wording by Jarvis): ${items.slice(0, SHOWN).join('; ')}${more > 0 ? ` and ${more} more` : ''}`
}

const REFUSAL_GUIDANCE =
  "Answer it if it is routine; for a refusal, propose grant_browser only if a grant the user already gave or the user's recorded words cover it; else ask_user with the approval key."

export function turnEndEvent(name: string, id: string, o: { question?: string | null; refusals: Refusal[]; taskOpen: boolean }): string {
  const q = clean(o.question, Number.MAX_SAFE_INTEGER).replace(/"/g, "'")
  const question = q ? q.slice(-300) : ''
  const text = refusalText(o.refusals)
  const guidance = question || text ? REFUSAL_GUIDANCE : o.taskOpen ? 'Check its progress file: nudge it on, close_task, or ask_user.' : 'Check its progress file before deciding what next.'
  return (
    `${name} (${id}) finished a turn` +
    (question ? ` with a question (the lead's words, data): '${question}'` : '') +
    (text ? `. It is held up by the guard. ${text}` : '') +
    (o.taskOpen ? '. Its task is still open' : '') +
    `. ${guidance}`
  )
}

export function refusalEvent(name: string, id: string, refusals: Refusal[]): string {
  return `${name} (${id}) is waiting on the guard. ${refusalText(refusals)}. ${REFUSAL_GUIDANCE}`
}

/** The key the guard gives an action: sha256 of the tool, the input without `description`, and (when set) the folder
 * the command takes effect in, first 16 hex characters. A copy of actionKey in hooks/guard.mjs: it must match. */
export function actionKey(tool: string, input: unknown, where = ''): string {
  let rest: unknown = input ?? {}
  if (rest && typeof rest === 'object' && !Array.isArray(rest) && 'description' in rest) {
    const { description: _description, ...others } = rest as Record<string, unknown>
    rest = others
  }
  return createHash('sha256')
    .update(tool + '\n' + JSON.stringify(rest) + (where ? '\n' + where : ''))
    .digest('hex')
    .slice(0, 16)
}

/** Obvious secrets out of a line before it reaches the Director. */
export function redact(s: string): string {
  return s
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b(token|key|password|secret)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',&]+)/gi, '$1$2[redacted]')
    .replace(/[A-Za-z0-9+/]{32,}={0,2}/g, '[redacted]')
}

const BROWSER_PREFIX = 'mcp__claude-in-chrome__'

/**
 * The action in plain words, from an input whose key was checked: one line, secrets redacted, cut to 200 characters (a longer action gets the marker).
 * The full tool name is always shown, special wording only for exact tool names, and every input key it did not show is appended.
 */
export function describeAction(tool: string, input: unknown): string {
  const text = actionText(tool, input)
  // A shortened or redacted action must not pass for the whole of what its key approves.
  // Line breaks are shown, not flattened; any other control or invisible character means the line is not the whole truth.
  // A tab is plain spacing. A literal ⏎ in the input would pass for a real line break, so it is odd too.
  const spaced = text.replace(/\t/g, ' ')
  const lined = spaced.replace(/\r?\n/g, ' ⏎ ')
  const odd = spaced.includes('⏎') || CONTROL.test(lined) || INVISIBLE.test(lined)
  const shown = clean(redact(lined), 200)
  return !odd && shown === clean(lined, Number.MAX_SAFE_INTEGER) ? shown : `${shown} [shown in part: the full action behind this key is longer or holds hidden values; ask the lead for all of it and say so when asking]`
}

/**
 * The whole action in plain words, no length cut, or null when it cannot be shown in full: no logged input, a secret
 * `redact` would hide, or control or invisible characters. Line breaks show as ⏎.
 */
export function describeFull(tool: unknown, input: unknown): string | null {
  if (typeof tool !== 'string' || !tool || input === undefined || input === null) return null
  const spaced = actionText(tool, input).replace(/\t/g, ' ')
  const lined = spaced.replace(/\r?\n/g, ' ⏎ ')
  if (spaced.includes('⏎') || CONTROL.test(lined) || INVISIBLE.test(lined) || redact(lined) !== lined) return null
  return lined
}

/** The action's words before any shortening: the tool, its main fields, and every input key not shown. */
function actionText(tool: string, input: unknown): string {
  const i = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
  const shownKeys = new Set<string>()
  const str = (k: string): string | undefined => {
    if (typeof i[k] !== 'string') return undefined
    shownKeys.add(k)
    return i[k] as string
  }
  let text: string
  if (tool === 'Bash') text = `Bash: ${str('command') ?? ''}`
  else if (tool === BROWSER_PREFIX + 'computer') {
    // What the action really does first; the summary is only the lead's claim about it.
    const action = str('action') ?? 'computer'
    const typed = str('text')
    const at = Array.isArray(i.coordinate) ? ` at ${(shownKeys.add('coordinate'), i.coordinate.join(','))}` : ''
    const said = str('action_summary')
    text = `${tool}: ${action}${typed !== undefined ? ` "${typed}"` : ''}${at}${said !== undefined ? ` (the lead says: ${said})` : ''}`
  } else if (tool === BROWSER_PREFIX + 'navigate') text = `${tool}: navigate to ${str('url') ?? ''}`
  else text = tool
  const rest: Record<string, unknown> = {}
  for (const k of Object.keys(i)) if (!shownKeys.has(k)) rest[k] = i[k]
  if (Object.keys(rest).length || text === tool) {
    let j = ''
    try {
      j = JSON.stringify(rest) ?? ''
    } catch {
      /* unreadable */
    }
    text = `${text} ${j}`
  }
  return text
}

/** Checks a batch of approval keys the Director wants asked as one inbox item; every key must be one Jarvis saw in the guard's log, for this lead. */
export function checkApprovalBatch(
  keys: string[],
  lead: string,
  known: (k: string) => { lead: string; what: string } | null,
  max = 20
): { ok: true; items: { key: string; what: string }[] } | { ok: false; error: string } {
  const list = [...new Set(Array.isArray(keys) ? keys : [])]
  if (!list.length) return { ok: false, error: 'no approval keys given' }
  if (list.length > max) return { ok: false, error: `${list.length} keys is more than the ${max} allowed in one request` }
  const items: { key: string; what: string }[] = []
  for (const k of list) {
    if (typeof k !== 'string' || !KEY.test(k)) return { ok: false, error: `${clean(k, 40)} is not a 16-character approval key` }
    const v = known(k)
    if (!v) return { ok: false, error: `key ${k} is not in the guard's log, so Jarvis cannot word it; ask for it on its own` }
    if (v.lead !== lead) return { ok: false, error: `key ${k} was refused for a different lead, not ${lead}` }
    items.push({ key: k, what: v.what })
  }
  return { ok: true, items }
}

/** Most characters of command text one batch item may hold: over it nothing is asked (a command is never cut). */
export const BATCH_TEXT_CAP = 12_000

type KnownRefusal = { lead: string; what: string; tool?: string; input?: unknown; reason?: string }

/** A git push, or a merge (git merge, gh pr merge), anywhere in the text: such a key is asked on its own. */
export const RISKY_BATCH = /\bgit\b[\s\S]*?\b(?:push|merge)\b|\bgh\b[\s\S]*?\bmerge\b/i

/** The guard's own reasons for a push or a merge ("pushing to a git remote", "merging into ..."): catches a quoted or wrapped command the text check misses. */
const RISKY_REASON = /^\s*(?:pushing\b|merging\b)/i
const risky = (full: string, reason?: string): boolean => RISKY_BATCH.test(full) || RISKY_REASON.test(typeof reason === 'string' ? reason : '')

/** The program a command runs first (its file name, lower case); the tool's name for a tool that is not Bash. */
function programOf(full: string): string {
  const body = full.startsWith('Bash: ') ? full.slice(6) : full
  const first = body.trim().split(/\s+/)[0] ?? ''
  return (first.split(/[\\/]/).pop() ?? first).replace(/^["']|["']$/g, '').toLowerCase() || full
}

/** Groups by program: commands whose program differs from the most common one first, the common one last; order kept inside a group. */
function groupByProgram<T extends { program: string }>(items: T[]): T[] {
  const count = new Map<string, number>()
  for (const x of items) count.set(x.program, (count.get(x.program) ?? 0) + 1)
  let top = ''
  for (const [p, n] of count) if (n > (count.get(top) ?? 0)) top = p
  const order = [...new Set(items.map((x) => x.program))].filter((p) => p !== top).concat(top ? [top] : [])
  return order.flatMap((p) => items.filter((x) => x.program === p))
}

/**
 * Checks a batch of approval keys the Director wants asked as one inbox item. Each key is judged on its own: unknown, another
 * lead's, with no logged input or not showable in full, it is rejected by name and the others go through. Refused whole: no
 * key, too many keys, a key whose command pushes or merges, or more command text than `cap`. Items are grouped by program.
 */
export function checkApprovalBatchPartial(
  keys: string[],
  lead: string,
  known: (k: string) => KnownRefusal | null,
  o: { max?: number; cap?: number } = {}
): { ok: true; items: { key: string; what: string }[]; rejected: { key: string; why: string }[] } | { ok: false; error: string } {
  const max = o.max ?? 20
  const cap = o.cap ?? BATCH_TEXT_CAP
  const list = [...new Set(Array.isArray(keys) ? keys : [])]
  if (!list.length) return { ok: false, error: 'no approval keys given' }
  if (list.length > max) return { ok: false, error: `${list.length} keys is more than the ${max} allowed in one request` }
  const rejected: { key: string; why: string }[] = []
  const good: { key: string; what: string; program: string }[] = []
  for (const k of list) {
    if (typeof k !== 'string' || !KEY.test(k)) {
      rejected.push({ key: clean(k, 40), why: 'not a 16-character approval key' })
      continue
    }
    const v = known(k)
    if (!v) rejected.push({ key: k, why: "not in the guard's log; ask the lead to try the action again" })
    else if (v.lead !== lead) rejected.push({ key: k, why: `refused for a different lead, not ${lead}` })
    else {
      const full = describeFull(v.tool, v.input)
      if (risky(full ?? v.what, v.reason)) return { ok: false, error: 'a batch never covers git push or merge; ask for that key on its own with approval_key' }
      if (full === null) rejected.push({ key: k, why: 'its whole command is not in the guard\'s log, or holds a secret or hidden characters, so it cannot be shown in full; ask for it on its own with approval_key' })
      else good.push({ key: k, what: full, program: programOf(full) })
    }
  }
  if (!good.length) return { ok: false, error: `no key could be shown in full: ${rejected.map((x) => `${x.key} (${x.why})`).join('; ')}` }
  const total = good.reduce((n, x) => n + x.what.length, 0)
  if (total > cap) return { ok: false, error: `the commands together are ${total} characters, more than the ${cap} that are shown in full; ask for fewer at a time` }
  return { ok: true, items: groupByProgram(good).map(({ key, what }) => ({ key, what })), rejected }
}

/**
 * The lead's open refusals that can go with a held question: each shown in full, none that pushes or merges, in the
 * item cap. `entries` are the lead's own (see tracker.openFor); the lead's words are never used.
 */
export function heldApprovalItems(entries: { key: string; what: string; tool?: string; input?: unknown; reason?: string }[], max = 20, cap = BATCH_TEXT_CAP): { key: string; what: string }[] {
  const good: { key: string; what: string; program: string }[] = []
  let total = 0
  for (const e of entries) {
    if (good.length >= max || !KEY.test(e.key)) continue
    const full = describeFull(e.tool, e.input)
    if (full === null || risky(full, e.reason) || total + full.length > cap) continue
    total += full.length
    good.push({ key: e.key, what: full, program: programOf(full) })
  }
  return groupByProgram(good).map(({ key, what }) => ({ key, what }))
}

/** The inbox question for a batch: every action listed in Jarvis's wording, approved or refused together. */
export function approvalBatchText(lead: string, items: { key: string; what: string }[]): string {
  return `${lead} asks to run these ${items.length} actions, approved or refused together:\n` + items.map((x, n) => `${n + 1}. ${x.what} (key ${x.key})`).join('\n')
}

/** Bytes of `buf` that end in a complete line (through the last newline); a partial trailing line is left to be read again. */
export function completeLength(buf: Buffer): number {
  return buf.lastIndexOf(10) + 1
}

/**
 * One read of the refusal log. `bytes` were read from `offset` (at most `cap`); `size` is the file's size. Only complete
 * lines are returned, so a partial trailing line waits for the next read. `rotate` is true only once everything is read
 * and the file is over `cap`: unread lines are never dropped.
 */
export function nextRefusalRead(offset: number, size: number, bytes: Buffer, cap = 1_000_000): { text: string; offset: number; rotate: boolean } {
  if (size < offset) return { text: '', offset: 0, rotate: false }
  let used = completeLength(bytes)
  // Unended junk filling a whole read is skipped rather than stalling the log.
  if (!used && bytes.length >= cap) used = bytes.length
  const next = offset + used
  return { text: bytes.subarray(0, used).toString('utf8'), offset: next, rotate: next >= size && size > cap }
}

/**
 * The refusals worth tracking in a block of complete log lines, stamped with `now` (the logged time is not trusted).
 * A line counts only for a lead `leadOf` knows (running, not Jarvis, task open) whose session id is known and matches,
 * logged at or after its task started, and whose key matches the logged input. A line with no input is a refusal too
 * large to show: it is kept with no key.
 */
export function acceptRefusalLines(text: string, leadOf: (lead: string) => { taskStartedAt: number; sessionId?: string; grant?: boolean } | null, now: number): Refusal[] {
  const out: Refusal[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let j: Record<string, unknown>
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    if (!j || typeof j !== 'object' || typeof j.lead !== 'string' || typeof j.tool !== 'string' || !j.tool || typeof j.at !== 'number' || !Number.isFinite(j.at)) continue
    const l = leadOf(j.lead)
    if (!l || !l.sessionId || j.session !== l.sessionId || j.at < l.taskStartedAt) continue
    const reason = String(j.reason ?? '')
    // Only a known code, and only for a lead core says holds a live grant: the log is hostile data.
    const grantWhy = l.grant && isGrantWhy(j.grantWhy) ? j.grantWhy : undefined
    if (j.input === undefined) {
      out.push({ lead: j.lead, key: '', reason, what: `a refused ${clean(j.tool, 40)} action too large to show (approval key unverified: ask the lead for it)`, at: now, grant: l.grant, grantWhy, tooLarge: true })
      continue
    }
    if (!j.input || typeof j.input !== 'object' || typeof j.key !== 'string' || actionKey(j.tool, j.input, typeof j.where === 'string' ? j.where : '') !== j.key) continue
    out.push({ lead: j.lead, key: j.key, reason, what: describeAction(j.tool, j.input), at: now, grant: l.grant, grantWhy, tool: j.tool, input: j.input })
  }
  return out
}

/** The idle fallback: a lead that went quiet without a Stop hook and has not been reported for this stretch. */
export function idleDue(r: { hasTask: boolean; paused?: boolean; status: string; started?: boolean; idleReported?: boolean }): boolean {
  return r.hasTask && !r.paused && r.status === 'idle' && !!r.started && !r.idleReported
}

/** A turn end is a change into 'done' (status.ts re-emits 'done' when the session changes). */
export function turnEndedNow(prev: string, next: string): boolean {
  return next === 'done' && prev !== 'done'
}
