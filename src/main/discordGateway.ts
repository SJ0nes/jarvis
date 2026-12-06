// Discord Gateway connection (part 2: receiving direct messages sent to Jarvis's own bot). This file only keeps the
// socket alive and hands parsed messages on; deciding which messages count is somebody else's job. Protocol details
// (opcodes, intents, close codes) are from Discord's Gateway docs, API v10, JSON encoding. The bot token is read
// through a function when an Identify or Resume goes out and is never stored, logged or put into a status; statuses
// are fixed sentences, never built from a frame, message text or an exception.
import { isObject } from './connectors/http.ts'

export type GatewayMessage = { id: string; channelId: string; authorId: string; authorBot: boolean; guildId: string | null; content: string; type: number }
export type GatewayStatus = { state: 'off' | 'connecting' | 'ready' | 'retrying' | 'token-refused' | 'error'; reason: string }

/** Receiving runs only when the user switched Discord on, a token is saved and an allowed user ID is set. */
export function shouldListen(discord: { enabled?: boolean; userId?: string } | undefined, hasToken: boolean): boolean {
  return discord?.enabled === true && hasToken && typeof discord.userId === 'string' && /^\d{17,20}$/.test(discord.userId)
}

export interface SocketLike {
  send(data: string): void
  close(code?: number): void
  onopen: ((ev?: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  onerror: ((ev?: unknown) => void) | null
}

export type GatewayOpts = {
  token: () => string | null
  onMessage: (m: GatewayMessage) => void
  onStatus?: (s: GatewayStatus) => void
  socket?: (url: string) => SocketLike
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  random?: () => number
}

const DEFAULT_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'
const QUERY = '/?v=10&encoding=json'
const INTENT_DIRECT_MESSAGES = 1 << 12
const MAX_FRAME = 1_000_000
const MAX_CONTENT = 4000
const SEEN_MAX = 200
const BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000]
const ZOMBIE_CLOSE = 4000

const REASON = {
  off: 'Discord receiving is switched off.',
  connecting: 'Connecting to Discord.',
  ready: 'Listening for Discord messages.',
  retrying: 'Lost the Discord connection; will retry.',
  refused: 'Discord refused the bot token. Paste a new one.',
  unreadable: "The saved token can't be read.",
  fatal: 'Discord would not accept the connection settings. Update Jarvis or check the bot setup.'
}

const FATAL_CODES = new Set([4010, 4011, 4012, 4013, 4014])
// Close codes after which the old session can no longer be resumed.
const FRESH_CODES = new Set([4003, 4007, 4009])

/** A MESSAGE_CREATE payload checked field by field; null if anything is the wrong shape. */
function parseMessage(d: unknown): GatewayMessage | null {
  if (!isObject(d)) return null
  const { id, channel_id: channelId, author, content, type } = d
  if (typeof id !== 'string' || id === '' || typeof channelId !== 'string' || channelId === '') return null
  if (!isObject(author) || typeof author.id !== 'string' || author.id === '') return null
  if (author.bot !== undefined && typeof author.bot !== 'boolean') return null
  if (typeof content !== 'string') return null
  if (typeof type !== 'number' || !Number.isInteger(type)) return null
  const g = d.guild_id
  if (g !== undefined && g !== null && (typeof g !== 'string' || g === '')) return null
  return { id, channelId, authorId: author.id, authorBot: author.bot === true, guildId: typeof g === 'string' ? g : null, content: content.slice(0, MAX_CONTENT), type }
}

function defaultSocket(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike
}

/** Keeps one Gateway connection alive (heartbeat, resume, quiet backoff) and delivers direct messages. Never throws. */
export class Gateway {
  private o: GatewayOpts
  private sock: SocketLike | null = null
  private active = false
  private st: GatewayStatus = { state: 'off', reason: REASON.off }
  private hbTimer: unknown = null
  private retryTimer: unknown = null
  private acked = true
  private seq: number | null = null
  private sessionId: string | null = null
  private resumeUrl: string | null = null
  private failures = 0
  private seen = new Set<string>()

  constructor(o: GatewayOpts) { this.o = o }

  private rand(): number {
    try {
      const r = (this.o.random ?? Math.random)()
      return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5
    } catch { return 0.5 }
  }

  private setT(fn: () => void, ms: number): unknown {
    const set = this.o.setTimer ?? ((f, d) => { const t = setTimeout(f, d); t.unref?.(); return t })
    return set(fn, Math.max(0, ms))
  }

  private clearT(t: unknown): void {
    try { (this.o.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(t) } catch { /* ignore */ }
  }

  private setStatus(s: GatewayStatus): void {
    if (s.state === this.st.state && s.reason === this.st.reason) return
    this.st = { ...s }
    try { this.o.onStatus?.({ ...s }) } catch { /* a listener must not break the connection */ }
  }

  status(): GatewayStatus { return { ...this.st } }
  running(): boolean { return this.active }

  start(): void {
    try {
      if (this.active) return
      this.active = true
      this.failures = 0
      this.seq = null
      this.sessionId = null
      this.resumeUrl = null
      this.seen.clear()
      this.connect()
    } catch { this.halt('error', REASON.fatal) }
  }

  stop(): void {
    try { this.halt('off', REASON.off) } catch { /* ignore */ }
  }

  /** Stops everything for good (until start() again): timers cleared, socket closed and detached. */
  private halt(state: GatewayStatus['state'], reason: string): void {
    this.active = false
    this.clearTimers()
    this.dropSocket(1000)
    this.setStatus({ state, reason })
  }

  private clearTimers(): void {
    if (this.hbTimer !== null) { this.clearT(this.hbTimer); this.hbTimer = null }
    if (this.retryTimer !== null) { this.clearT(this.retryTimer); this.retryTimer = null }
  }

  /** Detaches the socket so nothing it does later is seen, then closes it. */
  private dropSocket(code: number): void {
    const s = this.sock
    this.sock = null
    if (!s) return
    s.onopen = null; s.onmessage = null; s.onclose = null; s.onerror = null
    try { s.close(code) } catch { /* ignore */ }
  }

  private url(): string {
    const r = this.resumeUrl
    if (this.sessionId && r) return r
    return DEFAULT_URL
  }

  private connect(): void {
    if (!this.active) return
    this.clearTimers()
    this.dropSocket(1000)
    if (this.o.token() === null) { this.halt('error', REASON.unreadable); return }
    this.setStatus({ state: 'connecting', reason: REASON.connecting })
    let s: SocketLike
    try { s = (this.o.socket ?? defaultSocket)(this.url()) } catch { this.scheduleReconnect(); return }
    this.sock = s
    s.onmessage = (ev) => { if (this.sock === s) this.onFrame(ev.data) }
    s.onclose = (ev) => { if (this.sock === s) this.onClose(ev && typeof ev.code === 'number' ? ev.code : 0) }
    s.onerror = () => { /* a close follows; nothing from the error is kept */ }
  }

  /** Drops the socket and tries again after a quiet, growing wait (or a given one). */
  private scheduleReconnect(ms?: number, minMs = 0): void {
    if (!this.active) return
    this.clearTimers()
    this.dropSocket(ZOMBIE_CLOSE)
    let wait = ms
    if (wait === undefined) {
      wait = Math.max(minMs, BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)] * (0.75 + this.rand() * 0.5))
      this.failures++
    }
    this.setStatus({ state: 'retrying', reason: REASON.retrying })
    this.retryTimer = this.setT(() => { this.retryTimer = null; this.connect() }, wait)
  }

  private onClose(code: number): void {
    if (!this.active) return
    this.clearTimers()
    this.sock = null
    if (code === 4004) { this.halt('token-refused', REASON.refused); return }
    if (FATAL_CODES.has(code)) { this.halt('error', REASON.fatal); return }
    if (FRESH_CODES.has(code)) this.sessionId = null
    this.scheduleReconnect()
  }

  private send(payload: unknown): boolean {
    const s = this.sock
    if (!s) return false
    try { s.send(JSON.stringify(payload)); return true } catch { return false }
  }

  private heartbeat(): void {
    this.send({ op: 1, d: this.seq })
  }

  private beat(interval: number): void {
    this.hbTimer = null
    if (!this.active || !this.sock) return
    if (!this.acked) { this.scheduleReconnect(); return } // zombie: no ack since the last beat
    this.acked = false
    this.heartbeat()
    this.hbTimer = this.setT(() => this.beat(interval), interval)
  }

  private onHello(d: unknown): void {
    const interval = isObject(d) ? d.heartbeat_interval : undefined
    if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < 1) { this.scheduleReconnect(); return }
    this.acked = true
    if (this.hbTimer !== null) this.clearT(this.hbTimer)
    this.hbTimer = this.setT(() => this.beat(interval), interval * this.rand())
    const token = this.o.token()
    if (token === null) { this.halt('error', REASON.unreadable); return }
    if (this.sessionId && this.seq !== null) {
      this.send({ op: 6, d: { token, session_id: this.sessionId, seq: this.seq } })
    } else {
      this.sessionId = null
      this.send({ op: 2, d: { token, intents: INTENT_DIRECT_MESSAGES, properties: { os: 'windows', browser: 'jarvis', device: 'jarvis' } } })
    }
  }

  private onFrame(data: unknown): void {
    try {
      if (!this.active || typeof data !== 'string' || data.length > MAX_FRAME) return
      let f: unknown
      try { f = JSON.parse(data) } catch { return }
      if (!isObject(f) || typeof f.op !== 'number') return
      switch (f.op) {
        case 10: this.onHello(f.d); break
        case 1: this.heartbeat(); break
        case 11: this.acked = true; break
        case 7: this.scheduleReconnect(); break
        case 9:
          if (f.d !== true) { this.sessionId = null; this.seq = null }
          this.scheduleReconnect(undefined, 1_000 + this.rand() * 4_000)
          break
        case 0: this.onDispatch(f); break
        default: break
      }
    } catch { /* never throw out of a socket callback */ }
  }

  private onDispatch(f: Record<string, unknown>): void {
    if (typeof f.s === 'number' && Number.isFinite(f.s)) this.seq = f.s
    const d = f.d
    if (f.t === 'READY') {
      if (!isObject(d) || typeof d.session_id !== 'string' || d.session_id === '') return
      this.sessionId = d.session_id
      const r = d.resume_gateway_url
      this.resumeUrl = typeof r === 'string' && /^wss:\/\/[a-z0-9.-]+\.discord\.gg\/?$/i.test(r) ? r.replace(/\/$/, '') + QUERY : null
      this.ready()
    } else if (f.t === 'RESUMED') {
      this.ready()
    } else if (f.t === 'MESSAGE_CREATE') {
      const m = parseMessage(d)
      if (!m || this.seen.has(m.id)) return
      this.seen.add(m.id)
      if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as string)
      try { this.o.onMessage(m) } catch { /* a handler must not break the connection */ }
    }
  }

  private ready(): void {
    this.failures = 0
    this.setStatus({ state: 'ready', reason: REASON.ready })
  }
}
