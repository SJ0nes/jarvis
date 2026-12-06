// Discord direct messages through the user's own bot: the text that goes out, the HTTP calls, and the notifier
// that batches items and decides when to send. Messages leave Jarvis for a third party, so everything is cut down
// to plain short text and anything secret-looking is hidden. The bot token only ever goes into the Authorization
// header (the transport gets it from a function); no error, status or reason here is built from a response body
// or an exception message, only from fixed sentences. The user's replies are read elsewhere (discordGateway and
// discordInbound); this file only sends, including prompt answers to those replies (Notifier.reply).
import { isObject } from './connectors/http.ts'
import { INVISIBLE } from './waiting.ts'
import { replyParts } from './transcript.ts'
import type { DeliverResult } from './alerts.ts'

export type Urgency = 'now' | 'soon' | 'whenever'
export type DiscordItem =
  | { kind: 'question'; id: string; project: string; urgency: Urgency; question: string; options: string[]; approval: boolean }
  | { kind: 'finished'; project: string; outcome: string }
  | { kind: 'away'; summary: string }
  | { kind: 'report'; id: string; project: string; urgency: Urgency }
  | { kind: 'stalled'; summary: string }

const INVISIBLE_G = new RegExp(INVISIBLE.source, 'gu')
const spaceControls = (s: string): string => [...s].map((c) => (c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160) ? ' ' : c)).join('')

/** A fenced code block, closed or not: it comes out whole, with the placeholder. */
const FENCED = /```[\s\S]*?(?:```|$)/g

/** Fenced blocks and inline code replaced, stray backticks dropped. */
const withoutCode = (s: string): string => s.replace(FENCED, ' (code left out) ').replace(/`[^`]*`/g, ' (code left out) ').replace(/`/g, '')

/** The value after a label such as `password:` or `token=` hidden, also when it is on the next line. */
const hideLabelled = (s: string): string =>
  s
    .replace(/\b([A-Za-z_-]*(?:key|token|password|passwd|secret))\s*=\s*\S+/gi, '$1=[hidden]')
    .replace(/\b([A-Za-z_-]*(?:key|token|password|passwd|secret))\s*:\s*\S+/gi, '$1: [hidden]')

/** Text made safe for a phone message through a third party: no code, no mentions, no secrets, one line, at most `max` long. */
export function plain(text: string, max: number): string {
  let s = String(text ?? '')
  s = withoutCode(s)
  s = spaceControls(s).replace(INVISIBLE_G, '')
  s = s.replace(/@(?:everyone|here)/gi, '').replace(/<@[^>]*>/g, '')
  s = s.replace(/\s+/g, ' ').trim()
  s = hideLabelled(s)
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[hidden]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}/g, '[hidden]')
    .replace(/\bxox[a-z0-9]?-[A-Za-z0-9-]{8,}/gi, '[hidden]')
    .replace(/\bAKIA[0-9A-Z]{12,}/g, '[hidden]')
    .replace(/[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '[hidden]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[hidden]')
    .replace(/\s+/g, ' ').trim()
  const chars = [...s]
  return chars.length > max ? chars.slice(0, Math.max(0, max - 1)).join('') + '…' : s
}

const LIMIT = 1900

/** Most parts counted against the reply limit for one message (a longer one still goes whole when the minute is clear). */
const MAX_REPLIES_PER_MINUTE = 10

/**
 * The cleaned text of a message (code left out, no mentions, secrets hidden, whitespace tidied per line), split into
 * parts of at most 1900 characters that join back exactly. More than one part: each ends with its own "(i/n)" line,
 * which keeps it within Discord's 2,000. Nothing is cut.
 */
export function discordParts(text: string): string[] {
  const whole = hideLabelled(withoutCode(String(text ?? '')).replace(INVISIBLE_G, ''))
  const body = whole.split('\n').map((l) => plain(l, Infinity)).filter(Boolean).join('\n')
  if (!body) return []
  const parts = replyParts(body, LIMIT)
  if (parts.length === 1) return parts
  return parts.map((p, i) => `${p}\n(${i + 1}/${parts.length})`)
}

function line(item: DiscordItem): string {
  if (item.kind === 'question') {
    const head = `[${item.urgency}] ${plain(item.project, 60)}:`
    const id = plain(item.id, 40)
    if (item.approval) return `${head} an approval is waiting for your yes in the Jarvis inbox (inbox id ${id}).`
    const options = item.options.slice(0, 6).map((o) => plain(o, 60)).filter(Boolean)
    const reply = options.length > 0 ? ` — reply options: ${options.join(' / ')}` : ''
    return `${head} ${plain(item.question, 200)}${reply} (inbox id ${id})`
  }
  if (item.kind === 'report') return `[${item.urgency}] ${plain(item.project, 60)}: a report is waiting for your sign-off (inbox id ${plain(item.id, 40)}).`
  if (item.kind === 'finished') return `Done: ${plain(item.project, 60)}: ${plain(item.outcome, 200)}`
  if (item.kind === 'stalled') return `Work has stalled: ${plain(item.summary, 300)}`
  return `While you were away: ${plain(item.summary, 300)}`
}

/** One plain-text message for the items, at most 1900 characters; whole lines only, with a pointer to the inbox for what did not fit. */
export function formatBatch(items: DiscordItem[]): string {
  if (items.length === 0) return ''
  const lines = items.map(line)
  if (lines.length === 1) return `Jarvis: ${lines[0]}`.slice(0, LIMIT)
  const head = `Jarvis: ${lines.length} updates`
  const reserve = '…and 999 more in the Jarvis inbox.'.length + 1
  let out = head
  let kept = 0
  for (const l of lines) {
    if (out.length + 1 + l.length > LIMIT - (kept < lines.length - 1 ? reserve : 0)) break
    out += `\n${l}`
    kept++
  }
  if (kept < lines.length) out += `\n…and ${lines.length - kept} more in the Jarvis inbox.`
  return out.slice(0, LIMIT)
}

/** An inbox question that asks for a yes to an action (an approval key, several keys or a standing permission), as opposed to a plain question. */
export function isApprovalQuestion(q: { approvalKey?: string | null; approvalKeys?: readonly unknown[] | null; grant?: unknown; push?: unknown; merge?: unknown }): boolean {
  return !!q.approvalKey || !!q.grant || !!q.push || !!q.merge || !!q.approvalKeys?.length
}

/** The reply to a decision by Discord on a merge item. */
export const MERGE_DISCORD_REPLY = 'A merge can only be answered in the Jarvis inbox.'

/** The reply to a yes by Discord on an item whose commands or offer the user must see in full first. */
export const INBOX_YES_DISCORD_REPLY = 'That yes must be given in the Jarvis inbox, where every command is shown in full; nothing was approved.'

/** An item whose yes the user may give only in the inbox: a held question carrying open refusals, or a batch carrying a download offer. */
export function inboxOnlyYes(q: { approvalKeys?: readonly unknown[] | null; held?: unknown; downloadOffer?: unknown }): boolean {
  return !!q.downloadOffer || (!!q.held && !!q.approvalKeys?.length)
}

/** Whether a decision that arrived by Discord may go to core: an approval item needs a verified PIN for anything but a refusal, and never takes a free answer. */
export function discordDecisionAllowed(q: { approvalKey?: string | null; approvalKeys?: readonly unknown[] | null; grant?: unknown; push?: unknown; merge?: unknown; held?: unknown; downloadOffer?: unknown }, decision: 'approve' | 'reject' | 'answer' | 'ok', pinVerified: boolean): boolean {
  // A merge is answered in the Jarvis inbox only, whatever the decision and the PIN.
  if (q.merge) return false
  if (!isApprovalQuestion(q)) return true
  // A yes on commands or an offer the phone does not show in full is the inbox's alone; a refusal may come from anywhere.
  if (inboxOnlyYes(q) && decision !== 'reject') return false
  if (decision === 'reject') return true
  return pinVerified && decision !== 'answer'
}

export type DiscordStatus = { state: 'off' | 'no-token' | 'no-user' | 'checking' | 'ready' | 'token-refused' | 'error'; reason: string; bot?: string; lastSent?: number }

export interface Transport {
  whoAmI(): Promise<{ username: string }>
  openDm(userId: string): Promise<string>
  send(channelId: string, content: string): Promise<void>
}

export type DiscordErrorCode = 'token_refused' | 'token_unreadable' | 'forbidden' | 'rate_limited' | 'network' | 'timeout' | 'http_error' | 'bad_response'

/** A failed Discord call: a short code and the status only, never the URL, body, headers or token. */
export class DiscordError extends Error {
  code: DiscordErrorCode
  status: number | null
  retryAfterMs?: number
  constructor(code: DiscordErrorCode, status: number | null = null, retryAfterMs?: number) {
    super(status === null ? `Discord call failed: ${code}` : `Discord call failed: ${code} (${status})`)
    this.name = 'DiscordError'
    this.code = code
    this.status = status
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

const BASE = 'https://discord.com/api/v10'
const TIMEOUT_MS = 10_000

/** The three calls Jarvis needs, over global fetch. One try each: the notifier decides about retries. */
export function httpsTransport(token: () => string | null, fetcher?: typeof fetch): Transport {
  async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const t = token()
    if (!t) throw new DiscordError('token_unreadable')
    const f = fetcher ?? fetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const headers: Record<string, string> = { Authorization: `Bot ${t}`, 'User-Agent': 'DiscordBot (jarvis, 1)' }
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      let response: Response
      try {
        response = await f(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal })
      } catch {
        throw new DiscordError(controller.signal.aborted ? 'timeout' : 'network')
      }
      const status = response.status
      if (!response.ok) {
        if (status === 429) {
          let wait: number | undefined
          try {
            const j: unknown = await response.json()
            if (isObject(j) && typeof j.retry_after === 'number' && Number.isFinite(j.retry_after) && j.retry_after >= 0) wait = Math.ceil(j.retry_after * 1000)
          } catch { /* no usable body */ }
          if (wait === undefined) {
            const h = (response.headers.get('retry-after') ?? '').trim()
            if (/^\d+(\.\d+)?$/.test(h)) wait = Math.ceil(Number(h) * 1000)
          }
          throw new DiscordError('rate_limited', 429, wait)
        }
        await response.body?.cancel().catch(() => undefined)
        throw new DiscordError(status === 401 ? 'token_refused' : status === 403 ? 'forbidden' : 'http_error', status)
      }
      try {
        return await response.json()
      } catch {
        if (controller.signal.aborted) throw new DiscordError('timeout')
        throw new DiscordError('bad_response', status)
      }
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    async whoAmI() {
      const j = await call('GET', '/users/@me')
      if (!isObject(j) || typeof j.username !== 'string' || j.username === '') throw new DiscordError('bad_response')
      return { username: j.username }
    },
    async openDm(userId) {
      const j = await call('POST', '/users/@me/channels', { recipient_id: userId })
      if (!isObject(j) || typeof j.id !== 'string' || j.id === '') throw new DiscordError('bad_response')
      return j.id
    },
    async send(channelId, content) {
      await call('POST', `/channels/${encodeURIComponent(channelId)}/messages`, { content, allowed_mentions: { parse: [] } })
    }
  }
}

export type NotifierOpts = {
  transport: () => Transport | null
  userId: () => string | null
  enabled: () => boolean
  hasToken: () => boolean
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  onStatus?: (s: DiscordStatus) => void
  batchMs?: number
  minGapMs?: number
}

const MAX_PENDING = 50
const RETRY_MS = [30_000, 120_000, 600_000]
const MAX_RATE_WAIT_MS = 600_000
const REASON = {
  off: 'Discord is switched off.',
  noToken: 'No bot token is set.',
  noUser: 'No allowed user ID is set.',
  refused: 'Discord refused the bot token. Paste a new one.',
  unreadable: "The saved token can't be read. Paste it again.",
  rejected: 'Discord did not accept that user ID. Check it in Settings.',
  forbidden: 'Discord would not let the bot message that user. Check the user ID and that you share the bot\'s server.',
  unreachable: 'Could not reach Discord; will retry.',
  unreachableNow: 'Could not reach Discord.',
  slow: 'Discord asked Jarvis to slow down. Try again in a minute.'
}

/** Batches inbox items, finished tasks and the away report into one direct message, spaced out, and never throws. */
export class Notifier {
  private o: NotifierOpts
  private pending: DiscordItem[] = []
  private timer: unknown = null
  private st: DiscordStatus = { state: 'checking', reason: 'Not checked yet.' }
  private lastSent: number | undefined
  private lastBatchAt: number | null = null
  private blocked = false
  private sending = false
  private stopped = false
  private failures = 0
  private dm: { userId: string; channelId: string } | null = null
  private recheck: unknown = null
  private replyTimes: number[] = []

  constructor(o: NotifierOpts) { this.o = o }

  private now(): number { return (this.o.now ?? Date.now)() }
  private get batchMs(): number { return this.o.batchMs ?? 20_000 }
  private get minGapMs(): number { return this.o.minGapMs ?? 60_000 }

  private gate(): DiscordStatus | null {
    if (!this.o.enabled()) return { state: 'off', reason: REASON.off }
    if (!this.o.hasToken()) return { state: 'no-token', reason: REASON.noToken }
    if (!this.o.userId()) return { state: 'no-user', reason: REASON.noUser }
    return null
  }

  private set(s: DiscordStatus): DiscordStatus {
    const next: DiscordStatus = { ...s }
    if (this.lastSent !== undefined) next.lastSent = this.lastSent
    if (JSON.stringify(next) === JSON.stringify(this.st)) return next
    this.st = next
    try { this.o.onStatus?.({ ...next }) } catch { /* a listener must not break sending */ }
    return next
  }

  status(): DiscordStatus {
    const g = this.gate()
    return g ? { ...g, ...(this.lastSent !== undefined ? { lastSent: this.lastSent } : {}) } : { ...this.st }
  }

  add(item: DiscordItem): void {
    try {
      if (this.stopped || this.gate()) return
      if ((item.kind === 'question' || item.kind === 'report') && item.urgency === 'whenever') return
      this.pending.push(item)
      while (this.pending.length > MAX_PENDING) this.pending.shift()
      if (!this.blocked) this.schedule(this.batchMs)
    } catch { /* never crash Jarvis */ }
  }

  private schedule(ms: number): void {
    if (this.timer !== null || this.stopped) return
    const set = this.o.setTimer ?? ((fn, d) => { const t = setTimeout(fn, d); t.unref?.(); return t })
    this.timer = set(() => { this.timer = null; this.flush().catch(() => undefined) }, Math.max(0, ms))
  }

  private async flush(): Promise<void> {
    try {
      if (this.stopped || this.sending || this.blocked || this.pending.length === 0) return
      const g = this.gate()
      if (g) { this.pending = []; this.set(g); return }
      if (this.lastBatchAt !== null) {
        const wait = this.minGapMs - (this.now() - this.lastBatchAt)
        if (wait > 0) { this.schedule(wait); return }
      }
      this.sending = true
      const batch = this.pending
      this.pending = []
      try {
        await this.deliver(formatBatch(batch))
        this.failures = 0
        this.lastBatchAt = this.now()
        this.lastSent = this.lastBatchAt
        this.set({ state: 'ready', reason: 'Discord messages are on.', ...(this.st.bot ? { bot: this.st.bot } : {}) })
        if (this.pending.length > 0) this.schedule(this.batchMs)
      } catch (e) {
        this.afterFailure(e, batch)
      } finally {
        this.sending = false
      }
    } catch { /* never crash Jarvis */ }
  }

  /** Opens (or reuses) the DM and sends. Throws a DiscordError for anything that goes wrong. */
  private async deliver(content: string): Promise<void> {
    const user = this.o.userId()
    const transport = this.o.transport()
    if (!user || !transport) throw new DiscordError('token_refused')
    if (this.dm?.userId !== user) this.dm = null
    const channelId = this.dm?.channelId ?? (await transport.openDm(user))
    this.dm = { userId: user, channelId }
    await transport.send(channelId, content)
  }

  /** Sends the parts one after another, in order; stops at the first one that fails. */
  private async deliverParts(parts: string[]): Promise<void> {
    for (const p of parts) await this.deliver(p)
  }

  /**
   * A prompt answer to the user's own message: sent now, not batched and not held by the gap between batches. Same
   * gate, DM channel and transport as everything else; at most 10 a rolling minute, the rest dropped. Never throws.
   */
  reply(text: string): void {
    try {
      if (this.stopped || this.blocked || this.gate()) return
      const parts = discordParts(text)
      if (parts.length === 0) return
      // Each part counts against the limit; a message is sent whole or not at all.
      const t = this.now()
      this.replyTimes = this.replyTimes.filter((x) => t - x < 60_000)
      const cost = Math.min(parts.length, MAX_REPLIES_PER_MINUTE)
      if (this.replyTimes.length + cost > MAX_REPLIES_PER_MINUTE) return
      for (let i = 0; i < cost; i++) this.replyTimes.push(t)
      this.deliverParts(parts).then(
        () => {
          this.lastSent = this.now()
          this.set({ state: 'ready', reason: 'Discord messages are on.', ...(this.st.bot ? { bot: this.st.bot } : {}) })
        },
        (e) => {
          try {
            const code: DiscordErrorCode = e instanceof DiscordError ? e.code : 'network'
            if (code === 'token_refused' || code === 'token_unreadable') {
              this.blocked = true
              this.set({ state: 'token-refused', reason: code === 'token_unreadable' ? REASON.unreadable : REASON.refused })
            } else if (code === 'forbidden' || this.rejected(e)) {
              this.dm = null
              this.set({ state: 'error', reason: code === 'forbidden' ? REASON.forbidden : REASON.rejected })
            } else {
              this.dm = null
              this.set({ state: 'error', reason: code === 'rate_limited' ? REASON.slow : REASON.unreachable })
            }
          } catch { /* never crash Jarvis */ }
        }
      )
    } catch { /* never crash Jarvis */ }
  }

  private restore(batch: DiscordItem[]): void {
    this.pending = [...batch, ...this.pending]
    while (this.pending.length > MAX_PENDING) this.pending.shift()
  }

  /** A 4xx that is not a refused token, forbidden or rate limit (a wrong user ID, a missing channel): Discord will not take it. */
  private rejected(e: unknown): boolean {
    return e instanceof DiscordError && e.code === 'http_error' && e.status !== null && e.status >= 400 && e.status < 500
  }

  private backoff(): void {
    this.schedule(RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)])
    this.failures++
  }

  private afterFailure(e: unknown, batch: DiscordItem[]): void {
    const code: DiscordErrorCode = e instanceof DiscordError ? e.code : 'network'
    if (code === 'token_refused' || code === 'token_unreadable') {
      this.restore(batch)
      this.blocked = true
      this.set({ state: 'token-refused', reason: code === 'token_unreadable' ? REASON.unreadable : REASON.refused })
    } else if (code === 'forbidden' || this.rejected(e)) {
      this.dm = null
      this.set({ state: 'error', reason: code === 'forbidden' ? REASON.forbidden : REASON.rejected })
      if (this.pending.length > 0) this.schedule(this.batchMs)
    } else if (code === 'rate_limited' && e instanceof DiscordError && e.retryAfterMs !== undefined) {
      this.restore(batch)
      this.schedule(Math.min(MAX_RATE_WAIT_MS, Math.max(1_000, e.retryAfterMs)))
    } else {
      // Network, timeout, server error, a bad answer, or a rate limit with no usable wait: the normal backoff.
      this.restore(batch)
      this.dm = null
      this.backoff()
      this.set({ state: 'error', reason: code === 'rate_limited' ? REASON.slow : REASON.unreachable })
    }
  }

  private clearRecheck(): void {
    if (this.recheck === null) return
    try { (this.o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.recheck) } catch { /* ignore */ }
    this.recheck = null
  }

  /** After a check that failed for a reason that may pass (network, timeout, rate limit, server error): look again quietly. */
  private scheduleRecheck(waitMs?: number): void {
    if (this.recheck !== null || this.stopped) return
    let ms: number
    if (waitMs !== undefined) ms = Math.min(MAX_RATE_WAIT_MS, Math.max(1_000, waitMs))
    else { ms = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)]; this.failures++ }
    const set = this.o.setTimer ?? ((fn, d) => { const t = setTimeout(fn, d); t.unref?.(); return t })
    this.recheck = set(() => { this.recheck = null; this.check().catch(() => undefined) }, ms)
  }

  /** Asks Discord who the bot is. Called at startup and after settings change; a good answer lets held items go out. */
  async check(): Promise<DiscordStatus> {
    try {
      this.clearRecheck()
      const g = this.gate()
      if (g) { this.pending = []; return this.set(g) }
      // Settings may have changed: forget the DM channel and any earlier refusal, and ask afresh.
      this.dm = null
      this.blocked = false
      this.set({ state: 'checking', reason: 'Checking the bot with Discord.' })
      const transport = this.o.transport()
      if (!transport) return this.set({ state: 'no-token', reason: REASON.noToken })
      try {
        const me = await transport.whoAmI()
        this.blocked = false
        this.failures = 0
        this.clearRecheck()
        const done = this.set({ state: 'ready', reason: 'Discord messages are on.', bot: plain(me.username, 80) })
        if (this.pending.length > 0) this.schedule(this.batchMs)
        return done
      } catch (e) {
        const code: DiscordErrorCode = e instanceof DiscordError ? e.code : 'network'
        if (code === 'token_refused') { this.blocked = true; return this.set({ state: 'token-refused', reason: REASON.refused }) }
        if (code === 'token_unreadable') { this.blocked = true; return this.set({ state: 'token-refused', reason: REASON.unreadable }) }
        if (code === 'forbidden') return this.set({ state: 'error', reason: REASON.refused })
        if (code === 'rate_limited') {
          this.scheduleRecheck(e instanceof DiscordError ? e.retryAfterMs : undefined)
          return this.set({ state: 'error', reason: REASON.slow })
        }
        this.scheduleRecheck()
        return this.set({ state: 'error', reason: REASON.unreachableNow })
      }
    } catch {
      return { state: 'error', reason: REASON.unreachableNow }
    }
  }

  /** Sends a test message now, whether or not Discord is switched on. Returns a plain sentence for the user. */
  async test(): Promise<string> {
    try {
      if (!this.o.hasToken()) return REASON.noToken
      if (!this.o.userId()) return REASON.noUser
      try {
        await this.deliver('Jarvis: test message. If you can read this, Discord messages work.')
      } catch (e) {
        const code: DiscordErrorCode = e instanceof DiscordError ? e.code : 'network'
        if (code === 'token_refused') { this.blocked = true; this.set({ state: 'token-refused', reason: REASON.refused }); return REASON.refused }
        if (code === 'token_unreadable') { this.blocked = true; this.set({ state: 'token-refused', reason: REASON.unreadable }); return REASON.unreadable }
        if (code === 'forbidden') { this.dm = null; this.set({ state: 'error', reason: REASON.forbidden }); return REASON.forbidden }
        if (this.rejected(e)) { this.dm = null; this.set({ state: 'error', reason: REASON.rejected }); return REASON.rejected }
        this.dm = null
        return code === 'rate_limited' ? REASON.slow : REASON.unreachableNow
      }
      this.blocked = false
      this.failures = 0
      this.lastSent = this.now()
      this.set({ state: 'ready', reason: 'Discord messages are on.', ...(this.st.bot ? { bot: this.st.bot } : {}) })
      if (this.pending.length > 0) this.schedule(this.batchMs)
      return 'Sent. Check your Discord direct messages.'
    } catch {
      return REASON.unreachableNow
    }
  }

  /**
   * Sends one message now and says whether it went (for timed alerts). Not batched, not held by the batch gap, not
   * counted in reply()'s rate limit. Never throws; a failure comes back as a fixed sentence.
   */
  async sendNow(text: string): Promise<DeliverResult> {
    try {
      if (this.stopped) return { ok: false, reason: 'Jarvis is shutting down.' }
      const g = this.gate()
      if (g) return { ok: false, reason: g.reason }
      if (this.blocked) return { ok: false, reason: this.st.reason }
      const parts = discordParts(text)
      if (parts.length === 0) return { ok: false, reason: 'Nothing to send.' }
      try {
        await this.deliverParts(parts)
      } catch (e) {
        const code: DiscordErrorCode = e instanceof DiscordError ? e.code : 'network'
        if (code === 'token_refused' || code === 'token_unreadable') {
          this.blocked = true
          const reason = code === 'token_unreadable' ? REASON.unreadable : REASON.refused
          this.set({ state: 'token-refused', reason })
          return { ok: false, reason }
        }
        this.dm = null
        if (code === 'forbidden') { this.set({ state: 'error', reason: REASON.forbidden }); return { ok: false, reason: REASON.forbidden } }
        if (this.rejected(e)) { this.set({ state: 'error', reason: REASON.rejected }); return { ok: false, reason: REASON.rejected } }
        const reason = code === 'rate_limited' ? REASON.slow : REASON.unreachableNow
        this.set({ state: 'error', reason })
        return { ok: false, reason }
      }
      this.lastSent = this.now()
      this.set({ state: 'ready', reason: 'Discord messages are on.', ...(this.st.bot ? { bot: this.st.bot } : {}) })
      return { ok: true }
    } catch {
      return { ok: false, reason: REASON.unreachableNow }
    }
  }

  /** For shutdown: clears the timer and stops sending. */
  stop(): void {
    this.stopped = true
    this.clearRecheck()
    if (this.timer !== null) {
      try { (this.o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer) } catch { /* ignore */ }
      this.timer = null
    }
  }
}
