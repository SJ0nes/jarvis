/**
 * Timed alerts: a short line sent to the user's phone (Discord DM) at a set local time, by Jarvis itself.
 * Saved in `<dataDir>/alerts.json` so a restart loses none. Plain code, no model call.
 */
import fs from 'node:fs'
import path from 'node:path'
import { plain } from './discord.ts'

export type AlertRepeat = 'once' | 'weekdays'
export type AlertState = 'pending' | 'sent' | 'failed' | 'cancelled' | 'dropped'

export type Alert = {
  /** Short id, 'a1', 'a2', ... (never reused within one file). */
  id: string
  /** Cleaned with discord.ts `plain` and capped at ALERT_TEXT_MAX when set; never changed after. */
  text: string
  /** Local time, 'HH:MM' (24 h). */
  time: string
  /** Local date 'YYYY-MM-DD' for a one-off; absent for 'weekdays'. */
  date?: string
  repeat: AlertRepeat
  /** Who set it: 'director', 'front', or a free label such as 'seed'. */
  by: string
  createdAt: number
  /** Next firing, ms since epoch; null once a one-off is finished or cancelled. */
  nextAt: number | null
  /** A weekday alert stays 'pending' after each firing; its last outcome is in lastResult. */
  state: AlertState
  lastAt?: number
  /** 'sent', 'sent late', 'failed: <reason>', 'dropped: <reason>', 'cancelled'. Never holds a secret. */
  lastResult?: string
  /** Set (and saved) just before sending, cleared once the outcome is saved; one still set on load means Jarvis stopped mid-send. */
  sendingAt?: number
}

export type DeliverResult = { ok: true } | { ok: false; reason: string }
/** Sends one alert line (Discord, plus the desk). Must never throw; a failure comes back as { ok: false }. */
export type AlertDeliver = (line: string, alert: Alert, late: boolean) => Promise<DeliverResult>

export const ALERT_TEXT_MAX = 300
export const MAX_PENDING_ALERTS = 20
export const MAX_PENDING_WEEKDAYS = 10
export const MAX_ALERTS_PER_DAY = 30
/** Most alerts sent in one tick; the rest wait for the next. */
export const MAX_SENDS_PER_TICK = 5
/** An alert that comes due while Jarvis was off (or asleep) is sent late up to this long after its time, else dropped. */
export const LATE_WINDOW_MS = 15 * 60_000

export type AlertStoreOpts = {
  /** Full path of alerts.json. */
  file: string
  deliver: AlertDeliver
  /** One line for Jarvis's log. Never given the alert text's secrets (text is already cleaned). */
  log: (text: string) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  /** How often due alerts are looked for. Default 20 s. */
  tickMs?: number
}

export type SetInput = { time: string; date?: string; text: string; repeat?: AlertRepeat; by: string }
export type Result = { ok: true; alert: Alert } | { ok: false; reason: string }

export interface AlertStore {
  /** Adds an alert and saves the file at once. A bad time, past time, empty or too-long text comes back as a reason. Never throws. */
  set(input: SetInput): Result
  /** Pending alerts first (soonest first), then finished ones from the last 7 days. Loads the file on first use. */
  list(): Alert[]
  /** Cancels a pending alert by id and saves. Never throws. */
  cancel(id: string): Result
  /** Loads the file, deals with alerts missed while off (late or dropped), and starts looking every tickMs. */
  start(): void
  stop(): void
  /** One look for due alerts (exposed for tests). Resolves after any sends finish and the file is saved. */
  tick(): Promise<void>
}

const DAY_MS = 86_400_000
const KEEP_FINISHED_MS = 7 * DAY_MS
const LATE_NOTE_MS = 60_000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const STATES: readonly string[] = ['pending', 'sent', 'failed', 'cancelled', 'dropped']

const pad = (n: number): string => String(n).padStart(2, '0')
const clock = (ms: number): string => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
/** '27 Nov' */
const dayMonth = (ms: number): string => { const d = new Date(ms); return `${d.getDate()} ${MONTHS[d.getMonth()]}` }
/** 'Fri 27 Nov' */
const dayName = (ms: number): string => `${DAYS[new Date(ms).getDay()]} ${dayMonth(ms)}`

const parseTime = (s: string): [number, number] | null => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof s === 'string' ? s : '')
  return m ? [Number(m[1]), Number(m[2])] : null
}

const parseDate = (s: string): [number, number, number] | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof s === 'string' ? s : '')
  if (!m) return null
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
  const check = new Date(y, mo - 1, d)
  return check.getFullYear() === y && check.getMonth() === mo - 1 && check.getDate() === d ? [y, mo, d] : null
}

/** The next Monday to Friday at hh:mm strictly after `after`. */
function nextWeekday(hh: number, mm: number, after: number): number {
  const base = new Date(after)
  for (let i = 0; i < 9; i++) {
    const t = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, hh, mm).getTime()
    const dow = new Date(t).getDay()
    if (dow >= 1 && dow <= 5 && t > after) return t
  }
  return after + DAY_MS
}

/** The latest Monday to Friday at hh:mm at or before `at`. */
function prevWeekday(hh: number, mm: number, at: number): number | null {
  const base = new Date(at)
  for (let i = 0; i < 9; i++) {
    const t = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i, hh, mm).getTime()
    const dow = new Date(t).getDay()
    if (dow >= 1 && dow <= 5 && t <= at) return t
  }
  return null
}

/** 'Alert: <text>' or 'Alert (late, due 17:20): <text>'. Used for the Discord message and the desk. */
export function alertLine(a: Alert, late: boolean): string {
  return late ? `Alert (late, due ${a.time}): ${a.text}` : `Alert: ${a.text}`
}

/** The list_alerts tool's answer: one line per alert with id, when, repeat, state and last result; 'No alerts.' if none. */
export function describeAlerts(list: Alert[], now: number): string {
  if (list.length === 0) return 'No alerts.'
  void now
  return list.map((a) => {
    if (a.repeat === 'weekdays') {
      const next = a.state === 'pending' && a.nextAt !== null ? `, next ${dayName(a.nextAt)}` : ''
      const last = a.lastResult ? ` · last: ${a.lastResult}` : ''
      return `${a.id} · ${a.time} weekdays${next} · ${a.state}${last}${a.state === 'pending' ? ` · "${a.text}"` : ''}`
    }
    const d = a.date ? parseDate(a.date) : null
    const when = d ? `${a.time} ${dayName(new Date(d[0], d[1] - 1, d[2]).getTime())}` : a.time
    if (a.state === 'pending') return `${a.id} · ${when} · once · pending · "${a.text}"`
    const result = a.lastResult && a.lastResult !== a.state ? a.lastResult : a.state
    return `${a.id} · ${when} · once · ${result}`
  }).join('\n')
}

type FileShape = { version: 1; seq: number; alerts: Alert[] }

function validAlert(a: unknown): a is Alert {
  if (typeof a !== 'object' || a === null) return false
  const x = a as Record<string, unknown>
  return typeof x.id === 'string' && /^a\d+$/.test(x.id) && typeof x.text === 'string' && typeof x.time === 'string' &&
    (x.repeat === 'once' || x.repeat === 'weekdays') && typeof x.by === 'string' && typeof x.createdAt === 'number' &&
    (x.nextAt === null || (typeof x.nextAt === 'number' && Number.isFinite(x.nextAt))) &&
    typeof x.state === 'string' && STATES.includes(x.state)
}

export function createAlertStore(o: AlertStoreOpts): AlertStore {
  const now = (): number => (o.now ?? Date.now)()
  const tickMs = o.tickMs ?? 20_000
  let loaded = false
  let seq = 0
  let alerts: Alert[] = []
  let timer: unknown = null
  let running = false
  let started = false
  let ticking: Promise<void> | null = null
  let readFailLogged = false
  let sendingId: string | null = null

  const log = (t: string): void => { try { o.log(t) } catch { /* a logger must not break alerts */ } }

  /** Loads once. On a read error other than a missing file the store stays unloaded (nothing is saved) and the next call tries again. */
  function load(): void {
    if (loaded) return
    let raw: string
    try {
      raw = fs.readFileSync(o.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') { loaded = true; return }
      if (!readFailLogged) log('Alerts file could not be read just now; will try again.')
      readFailLogged = true
      return
    }
    readFailLogged = false
    loaded = true
    try {
      const j = JSON.parse(raw) as Partial<FileShape> | null
      if (!j || j.version !== 1 || typeof j.seq !== 'number' || !Number.isFinite(j.seq) || !Array.isArray(j.alerts) || !j.alerts.every(validAlert)) throw new Error('shape')
      alerts = j.alerts
      seq = Math.max(j.seq, ...alerts.map((a) => Number(a.id.slice(1))), 0)
    } catch {
      alerts = []
      seq = 0
      quarantine()
      return
    }
    settleInterrupted()
  }

  /** An alert still marked as sending: Jarvis stopped mid-send. Never resend it. */
  function settleInterrupted(): void {
    let changed = false
    for (const a of alerts) {
      if (a.sendingAt === undefined) continue
      const at = a.sendingAt
      delete a.sendingAt
      a.lastAt = at
      a.lastResult = 'may have been sent (Jarvis stopped during the send)'
      if (a.state === 'pending') advance(a, 'sent', at)
      log(`Alert ${a.id} may have been sent; Jarvis stopped during the send. Not resent.`)
      changed = true
    }
    if (changed) save()
  }

  function quarantine(): void {
    try {
      fs.renameSync(o.file, `${o.file}.bad`)
      log('Alerts file could not be read; moved it to alerts.json.bad and started empty.')
    } catch {
      log('Alerts file could not be read; started empty.')
    }
  }

  function save(): void {
    const t = now()
    alerts = alerts.filter((a) => a.state === 'pending' || t - (a.lastAt ?? a.createdAt) <= KEEP_FINISHED_MS)
    const tmp = `${o.file}.${process.pid}.tmp`
    try {
      fs.mkdirSync(path.dirname(o.file), { recursive: true })
      const body: FileShape = { version: 1, seq, alerts }
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2))
      fs.renameSync(tmp, o.file)
    } catch {
      try { fs.rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
      log('Alerts could not be saved.')
    }
  }

  function set(input: SetInput): Result {
    try {
      load()
      if (!loaded) return { ok: false, reason: 'Could not read the alerts file just now; try again.' }
      const t = parseTime(input?.time)
      if (!t) return { ok: false, reason: 'Time must be HH:MM, 24 hour (for example 17:20).' }
      const repeat: AlertRepeat = input.repeat ?? 'once'
      if (repeat !== 'once' && repeat !== 'weekdays') return { ok: false, reason: "Repeat must be 'once' or 'weekdays'." }
      const n = now()
      let date: string | undefined
      let nextAt: number
      if (repeat === 'weekdays') {
        if (input.date !== undefined && input.date !== '') return { ok: false, reason: 'A weekday alert takes no date.' }
        nextAt = nextWeekday(t[0], t[1], n)
      } else if (input.date !== undefined && input.date !== '') {
        const d = parseDate(input.date)
        if (!d) return { ok: false, reason: 'Date must be a real date as YYYY-MM-DD.' }
        nextAt = new Date(d[0], d[1] - 1, d[2], t[0], t[1]).getTime()
        if (nextAt <= n) return { ok: false, reason: 'That date and time have passed.' }
        date = input.date
      } else {
        const today = new Date(n)
        nextAt = new Date(today.getFullYear(), today.getMonth(), today.getDate(), t[0], t[1]).getTime()
        if (nextAt <= n) return { ok: false, reason: 'That time has already passed today; give a date.' }
        date = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
      }
      if (repeat === 'once' && nextAt - n > 366 * DAY_MS) return { ok: false, reason: 'That is more than a year ahead; the most is 366 days.' }
      const trimmed = String(input.text ?? '').trim()
      if (!trimmed) return { ok: false, reason: 'Text is empty.' }
      const len = [...trimmed].length
      if (len > ALERT_TEXT_MAX) return { ok: false, reason: `Text is ${len} characters; the most is ${ALERT_TEXT_MAX}.` }
      // `plain` can lengthen text (key=x becomes key=[hidden]); give it room so it never cuts, then refuse if too long.
      const text = plain(trimmed, ALERT_TEXT_MAX * 10)
      if (!text) return { ok: false, reason: 'Nothing is left of that text once code and secrets are hidden.' }
      const cleanLen = [...text].length
      if (cleanLen > ALERT_TEXT_MAX) return { ok: false, reason: `Text is ${cleanLen} characters once secrets are hidden; the most is ${ALERT_TEXT_MAX}.` }
      const pending = alerts.filter((a) => a.state === 'pending')
      if (pending.length >= MAX_PENDING_ALERTS) return { ok: false, reason: `There are already ${MAX_PENDING_ALERTS} pending alerts; cancel one first.` }
      if (repeat === 'weekdays' && pending.filter((a) => a.repeat === 'weekdays').length >= MAX_PENDING_WEEKDAYS) return { ok: false, reason: `There are already ${MAX_PENDING_WEEKDAYS} pending weekday alerts; cancel one first.` }
      if (alerts.filter((a) => a.createdAt > n - DAY_MS).length >= MAX_ALERTS_PER_DAY) return { ok: false, reason: `${MAX_ALERTS_PER_DAY} alerts have been set in the last 24 hours; wait before setting more.` }
      const alert: Alert = {
        id: `a${++seq}`,
        text,
        time: input.time,
        ...(date !== undefined ? { date } : {}),
        repeat,
        by: plain(String(input.by ?? ''), 40) || 'unknown',
        createdAt: n,
        nextAt,
        state: 'pending'
      }
      alerts.push(alert)
      save()
      return { ok: true, alert: { ...alert } }
    } catch {
      return { ok: false, reason: 'The alert could not be set.' }
    }
  }

  function list(): Alert[] {
    try {
      load()
      if (!loaded) return []
      const t = now()
      const pending = alerts.filter((a) => a.state === 'pending').sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0))
      const done = alerts.filter((a) => a.state !== 'pending' && t - (a.lastAt ?? a.createdAt) <= KEEP_FINISHED_MS)
        .sort((a, b) => (b.lastAt ?? b.createdAt) - (a.lastAt ?? a.createdAt))
      return [...pending, ...done].map((a) => ({ ...a }))
    } catch {
      return []
    }
  }

  function cancel(id: string): Result {
    try {
      load()
      if (!loaded) return { ok: false, reason: 'Could not read the alerts file just now; try again.' }
      if (sendingId === id) return { ok: false, reason: `${id} is being sent right now; too late to cancel.` }
      const a = alerts.find((x) => x.id === id)
      if (!a) return { ok: false, reason: `No alert ${id}.` }
      if (a.state !== 'pending') return { ok: false, reason: `Alert ${id} is already ${a.state}.` }
      a.state = 'cancelled'
      a.nextAt = null
      a.lastResult = 'cancelled'
      save()
      return { ok: true, alert: { ...a } }
    } catch {
      return { ok: false, reason: 'The alert could not be cancelled.' }
    }
  }

  /** Rolls a weekday alert on, or finishes a one-off. */
  function advance(a: Alert, state: AlertState, at: number): void {
    if (a.repeat === 'weekdays') {
      const t = parseTime(a.time) ?? [0, 0]
      a.nextAt = nextWeekday(t[0], t[1], at)
    } else {
      a.state = state
      a.nextAt = null
    }
  }

  async function runTick(): Promise<void> {
    load()
    if (!loaded) return
    const due = alerts.filter((a) => a.state === 'pending' && a.nextAt !== null && a.nextAt <= now())
      .sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0))
    let sends = 0
    for (const a of due) {
      if (a.state !== 'pending' || a.nextAt === null) continue
      const t = now()
      let dueAt = a.nextAt
      if (t - dueAt > LATE_WINDOW_MS && a.repeat === 'weekdays') {
        // Off for days: the stored time is old, but the latest weekday run may still be inside the late window.
        const hm = parseTime(a.time) ?? [0, 0]
        const latest = prevWeekday(hm[0], hm[1], t)
        if (latest !== null && latest > dueAt && t - latest <= LATE_WINDOW_MS) {
          log(`Alert ${a.id} dropped: earlier runs missed, last due ${clock(dueAt)} ${dayMonth(dueAt)}, Jarvis was off or asleep`)
          dueAt = latest
          a.nextAt = latest
        }
      }
      const overdue = t - dueAt
      if (overdue > LATE_WINDOW_MS) {
        advance(a, 'dropped', t)
        a.lastAt = t
        a.lastResult = `dropped: Jarvis was off or asleep at ${clock(dueAt)} ${dayMonth(dueAt)}`
        log(`Alert ${a.id} dropped: due ${clock(dueAt)} ${dayMonth(dueAt)}, Jarvis was off or asleep`)
        save()
        continue
      }
      if (sends >= MAX_SENDS_PER_TICK) break
      sends++
      const late = overdue > LATE_NOTE_MS
      // Mark it as in flight and save first: a crash during the send must never lead to a second send.
      a.sendingAt = t
      sendingId = a.id
      save()
      let r: DeliverResult
      try {
        r = await o.deliver(alertLine(a, late), { ...a }, late)
      } catch {
        r = { ok: false, reason: 'send error' }
      }
      sendingId = null
      delete a.sendingAt
      const after = now()
      advance(a, r.ok ? 'sent' : 'failed', after)
      a.lastAt = after
      a.lastResult = r.ok ? (late ? 'sent late' : 'sent') : `failed: ${r.reason}`
      log(r.ok ? `Alert ${a.id} sent` : `Alert ${a.id} failed: ${r.reason}`)
      save()
    }
  }

  function tick(): Promise<void> {
    if (ticking) return ticking
    ticking = (async () => {
      try { await runTick() } catch { log('Alerts check failed.') } finally { ticking = null }
    })()
    return ticking
  }

  function arm(): void {
    if (!running) return
    clear() // never two timers, even if a tick that began before stop() and start() finishes now
    const fn = (): void => {
      timer = null
      tick().finally(arm).catch(() => undefined)
    }
    timer = o.setTimer ? o.setTimer(fn, tickMs) : (() => { const h = setTimeout(fn, tickMs); h.unref?.(); return h })()
  }

  function clear(): void {
    if (timer === null) return
    try { (o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(timer) } catch { /* ignore */ }
    timer = null
  }

  return {
    set,
    list,
    cancel,
    start() {
      try {
        if (started) return
        started = true
        running = true
        load()
        tick().finally(arm).catch(() => undefined)
      } catch { /* never crash Jarvis */ }
    },
    stop() {
      running = false
      started = false
      clear()
    },
    tick
  }
}
