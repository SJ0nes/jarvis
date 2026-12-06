// Three fixed spoken changes to a local app, sent to its change route, only after a read-back gets a clear yes (see
// voiceConfirm.ts and docs/voice-commands.md). The profile alone names the address, header and data file. Heard words only
// select what to change: every id comes from the data file, the stage from a fixed list and the date is worked out here.
// The one thing taken from speech and sent is the next step's text, cut down to plain words.
import { readFileSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { localPath, type AppEntry } from './appControl.ts'
import { bare, confirmOnly, normalise, type VoiceCommand } from './voiceCommands.ts'
import type { Change, Done, Prepared } from './voiceConfirm.ts'

const STAGE_KEYS = ['saved', 'applied', 'online_test', 'interview', 'assessment_centre', 'offer', 'rejected', 'withdrawn'] as const
type StageKey = (typeof STAGE_KEYS)[number]

export interface ChangesConfig {
  /** http://127.0.0.1:<port>/<path>, and nothing else. */
  url: string
  /** The header the route wants, set to 1. */
  header: string
  file: string
  version: { field: string; is: string | number | boolean }
  /** What each stage is called aloud. */
  stages: Record<StageKey, string>
  /** The app's shared change key: the header it goes in and the full path of the file holding it, read for each change. */
  token?: { header: string; file: string }
}

/** `no-key`: the change key could not be read, so nothing was sent. */
export type PostResult = { kind: 'refused' } | { kind: 'timeout' } | { kind: 'reset' } | { kind: 'no-key' } | { kind: 'status'; code: number; json: unknown }

/** The change key as it is sent. Never logged, said, shown or stored. */
export interface ChangeKey {
  header: string
  value: string
}

export interface ChangeDeps {
  now: () => Date
  readFile?: (path: string) => string
  post?: (cfg: ChangesConfig, body: object, key?: ChangeKey) => Promise<PostResult>
  /** How long to wait for the app's answer; 10000 when left out. */
  timeoutMs?: number
}

const URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})(\/[A-Za-z0-9/_-]*)$/
const HEADER_RE = /^x-[a-z0-9-]{1,60}$/
const SPOKEN_RE = /^[A-Za-z]+(?: [A-Za-z]+)*$/
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/
const MAX_BYTES = 5 * 1024 * 1024
const MAX_CHARS = 60
const MAX_EVENT_WORDS = 8
const MAX_EVENT_CHARS = 60
const MAX_ANSWER_BYTES = 1024 * 1024

type Row = Record<string, unknown>
const isObject = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const own = (o: unknown, key: string): unknown => (isObject(o) && Object.hasOwn(o, key) ? o[key] : undefined)
const dig = (data: unknown, path: string): unknown => path.split('.').reduce(own, data)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** What is wrong with an app's changes block; null when it is usable. */
function problem(r: unknown): string | null {
  if (!isObject(r)) return 'changes must be an object'
  if (!Object.keys(r).every((k) => ['url', 'header', 'file', 'version', 'stages', 'token'].includes(k))) return 'changes has a key that is not known'
  const url = typeof r.url === 'string' ? URL_RE.exec(r.url) : null
  if (!url || Number(url[1]) < 1 || Number(url[1]) > 65535) return 'url must be http://127.0.0.1:<port>/<path>'
  if (typeof r.header !== 'string' || !HEADER_RE.test(r.header)) return 'header must start x- and be lowercase letters, digits and dashes'
  const file = typeof r.file === 'string' ? localPath(r.file) : null
  if (!file || !/\.json$/i.test(file) || /(?:^|\\)\.\.(?:\\|$)/.test(file)) return 'file must be a full path on this PC ending .json'
  const v = r.version
  if (!isObject(v) || !Object.keys(v).every((k) => k === 'field' || k === 'is') || !isText(v.field) || !['string', 'number', 'boolean'].includes(typeof v.is)) return 'version needs a field and the value it must be'
  const s = r.stages
  if (!isObject(s) || Object.keys(s).length !== STAGE_KEYS.length || !STAGE_KEYS.every((k) => typeof s[k] === 'string' && SPOKEN_RE.test(s[k] as string))) return 'stages must name each of the eight stages in plain words'
  if (new Set(STAGE_KEYS.map((k) => normalise(s[k] as string))).size !== STAGE_KEYS.length) return 'two stages are said the same way'
  if (r.token !== undefined && !tokenFile(r.token, r.header)) return 'token needs a header (not the change header), the app folder as a full path and a file inside it'
  return null
}

/** The full path of the change key file from a token block, or null when the block is not usable. */
function tokenFile(t: unknown, changeHeader: unknown): string | null {
  if (!isObject(t) || !Object.keys(t).every((k) => ['header', 'folder', 'file'].includes(k))) return null
  if (typeof t.header !== 'string' || !HEADER_RE.test(t.header) || t.header === changeHeader) return null
  const folder = typeof t.folder === 'string' ? localPath(t.folder) : null
  if (!folder || /(?:^|\\)\.\.(?:\\|$)/.test(folder)) return null
  if (typeof t.file !== 'string' || !/^[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)*$/.test(t.file) || t.file.split(/[\\/]/).some((p) => p === '..' || p === '.')) return null
  return `${folder.replace(/\\+$/, '')}\\${t.file.replace(/\//g, '\\')}`
}

const KEY_RE = /^[\x21-\x7e]{1,1024}$/
const MAX_KEY_BYTES = 4096

/** The change key: the first line of its file, or null when it is missing, empty or not one plain word. */
function readKey(file: string, readFile: (path: string) => string): string | null {
  try {
    const found = statSync(file)
    if (!found.isFile() || found.size > MAX_KEY_BYTES) return null
    const line = readFile(file).replace(/^﻿/, '').split(/\r?\n/)[0].trim()
    return KEY_RE.test(line) ? line : null
  } catch {
    return null
  }
}

/** The changes block of an app, or null with a warning saying why it is refused. */
export function readChanges(raw: unknown, warn: (why: string) => void): ChangesConfig | null {
  const why = problem(raw)
  if (why) {
    warn(why)
    return null
  }
  const r = raw as ChangesConfig & { token?: { header: string } }
  const cfg: ChangesConfig = { url: r.url, header: r.header, file: localPath(r.file)!, version: { field: r.version.field, is: r.version.is }, stages: { ...r.stages } }
  if (r.token !== undefined) cfg.token = { header: r.token.header, file: tokenFile(r.token, r.header)! }
  return cfg
}

/**
 * One POST to the app on the loopback address, with only the headers it needs: no Origin, no Sec-Fetch headers, no cookies.
 * Never resent. `reset` is any failure after the connection was tried that is not a refusal.
 */
export function postChange(cfg: Pick<ChangesConfig, 'url' | 'header'>, body: object, timeoutMs: number, key?: ChangeKey): Promise<PostResult> {
  return new Promise((resolve) => {
    const target = URL_RE.exec(cfg.url)
    if (!target) return resolve({ kind: 'refused' })
    const payload = JSON.stringify(body)
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (r: PostResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.destroy()
      resolve(r)
    }
    const req = request(
      { host: '127.0.0.1', port: Number(target[1]), path: target[2], method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), [cfg.header]: '1', ...(key ? { [key.header]: key.value } : {}) } },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size > MAX_ANSWER_BYTES) return finish({ kind: 'reset' })
          chunks.push(c)
        })
        res.on('end', () => {
          let json: unknown = null
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            // not json: left null
          }
          finish({ kind: 'status', code: res.statusCode ?? 0, json })
        })
        res.on('error', () => finish({ kind: 'reset' }))
        res.on('close', () => finish({ kind: 'reset' }))
      }
    )
    timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
    req.on('error', (e: NodeJS.ErrnoException) => finish({ kind: e.code === 'ECONNREFUSED' ? 'refused' : 'reset' }))
    req.end(payload)
  })
}

// ---- reading the data file ----

/** Why there is no answer; the message is said aloud, so it never holds data, paths or error text. */
class Unavailable extends Error {}

interface Data {
  apps: Row[]
  firms: Row[]
  contacts: Row[]
}

function defaultRead(path: string): string {
  const found = statSync(path)
  if (!found.isFile() || found.size > MAX_BYTES) throw new Error('not readable')
  return readFileSync(path, 'utf8')
}

function load(cfg: ChangesConfig, deps: ChangeDeps): Data {
  let text: string
  try {
    text = (deps.readFile ?? defaultRead)(cfg.file)
  } catch {
    throw new Unavailable('read')
  }
  let data: unknown
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    throw new Unavailable('read')
  }
  if (dig(data, cfg.version.field) !== cfg.version.is) throw new Unavailable('version')
  const rows = (key: string): Row[] => {
    const list = dig(data, `store.${key}`)
    if (!Array.isArray(list)) throw new Unavailable('read')
    return list.filter(isObject)
  }
  return { apps: rows('applications'), firms: rows('firms'), contacts: rows('contacts') }
}

/** A value from the data as it may be said: one short line with no control or invisible characters. */
function clean(v: unknown): string {
  if (typeof v !== 'string') return ''
  const line = v.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/ {2,}/g, ' ').trim()
  return Array.from(line).slice(0, MAX_CHARS).join('').trim()
}

/** A field as it is compared: empty is null, and a number is its text. */
const val = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : typeof v === 'string' ? v : JSON.stringify(v))
type Snap = Record<string, string | null>
const snap = (row: unknown, fields: readonly string[]): Snap => Object.fromEntries(fields.map((f) => [f, val(own(row, f))]))
const sameSnap = (a: Snap, b: Snap): boolean => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k])

const APP_FIELDS = ['stage', 'interviewRound', 'appliedOn', 'nextEvent', 'nextEventOn'] as const
const STAGE_FIELDS = ['stage', 'nextEvent', 'nextEventOn'] as const

interface AppRow {
  raw: Row
  id: string
  firm: string
  role: string
  /** Normalised ways it may be named aloud. */
  names: string[]
}

interface ContactRow {
  raw: Row
  id: string
  name: string
  firm: string
  names: string[]
}

const firmOf = (data: Data, firmId: unknown): string => clean(data.firms.find((f) => f.id === firmId && firmId !== undefined)?.name)

function appRows(data: Data): AppRow[] {
  return data.apps.flatMap((raw): AppRow[] => {
    const firm = firmOf(data, raw.firmId)
    const role = clean(raw.role)
    if (!firm) return []
    const f = normalise(firm)
    const r = normalise(role)
    return [{ raw, id: str(raw.id), firm, role, names: [f, ...(r ? [`${f} ${r}`, `${r} at ${f}`] : [])] }]
  })
}

function contactRows(data: Data): ContactRow[] {
  return data.contacts.flatMap((raw): ContactRow[] => {
    const name = clean(raw.name)
    if (!name) return []
    const firm = firmOf(data, raw.firmId)
    const full = normalise(name)
    const first = full.split(' ')[0]
    const f = normalise(firm)
    const short = [full, first]
    return [{ raw, id: str(raw.id), name, firm, names: [...short, ...(f ? short.map((n) => `${n} at ${f}`) : [])] }]
  })
}

function ambiguousApps(rows: AppRow[]): string {
  const firms = new Set(rows.map((r) => r.firm))
  if (firms.size === 1) return `${rows[0].firm} has ${rows.length} applications: ${rows.map((r) => r.role).join(', ')}. Say which, with the role.`
  return `${rows.length} applications match: ${rows.map((r) => `${r.firm}, ${r.role}`).join('; ')}. Say which, with the role.`
}

const withFirm = (c: ContactRow): string => (c.firm ? `${c.name} at ${c.firm}` : c.name)

// ---- dates ----

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const ONES = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth']
const ORDINALS = new Map<string, number>([
  ...ONES.map((w, i): [string, number] => [w, i + 1]),
  ...ONES.slice(0, 9).map((w, i): [string, number] => [`twenty ${w}`, 21 + i]),
  ['thirtieth', 30],
  ['thirty first', 31]
])

const monthOf = (w: string): number | null => {
  const full = MONTHS.indexOf(w)
  if (full >= 0) return full + 1
  const short = w === 'sept' ? 'sep' : w
  const i = short.length === 3 ? MONTHS.findIndex((m) => m.startsWith(short)) : -1
  return i >= 0 ? i + 1 : null
}

const dayOf = (words: string[]): number | null => {
  const text = words.join(' ')
  const digits = /^(\d{1,2})(?:st|nd|rd|th)?$/.exec(text)
  const n = digits ? Number(digits[1]) : ORDINALS.get(text)
  return n !== undefined && n >= 1 && n <= 31 ? n : null
}

const DAY_MS = 86_400_000
const dayNumber = (y: number, m: number, d: number): number | null => {
  const ms = Date.UTC(y, m - 1, d)
  const back = new Date(ms)
  return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === d ? ms / DAY_MS : null
}
const isoOf = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10)
const cap = (w: string): string => w[0].toUpperCase() + w.slice(1)

function spokenDate(n: number): string {
  const d = new Date(n * DAY_MS)
  return `${cap(WEEKDAYS[d.getUTCDay()])} ${d.getUTCDate()} ${cap(MONTHS[d.getUTCMonth()])} ${d.getUTCFullYear()}`
}

/** Today's calendar date in London, as a day number. */
function londonToday(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const part = (t: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === t)!.value)
  return dayNumber(part('year'), part('month'), part('day'))!
}

type Dated = { ok: true; day: number } | { ok: false; say: string }
const unclear: Dated = { ok: false, say: "I didn't catch the date." }
const noSuchDate: Dated = { ok: false, say: 'There is no such date.' }

/** A spoken date as a day number, from words already normalised. */
function parseDate(text: string, today: number): Dated {
  if (text === 'today') return { ok: true, day: today }
  if (text === 'tomorrow') return { ok: true, day: today + 1 }
  const weekday = WEEKDAYS.indexOf(text)
  if (weekday >= 0) return { ok: true, day: today + ((weekday - new Date(today * DAY_MS).getUTCDay() + 6) % 7) + 1 }
  const words = text.split(' ').filter((w) => w !== 'the' && w !== 'of')
  const at = words.findIndex((w) => monthOf(w) !== null)
  if (at < 0) return unclear
  const month = monthOf(words[at])!
  let year: number | null = null
  let right = words.slice(at + 1)
  const left = words.slice(0, at)
  if (/^\d{4}$/.test(right[right.length - 1] ?? '') && (left.length || right.length > 1)) {
    year = Number(right[right.length - 1])
    right = right.slice(0, -1)
  }
  const day = dayOf(left.length ? left : right)
  if (day === null || (left.length && right.length)) return unclear
  if (year !== null) {
    const n = dayNumber(year, month, day)
    return n === null ? noSuchDate : n < today ? { ok: false, say: 'That date has passed.' } : { ok: true, day: n }
  }
  const thisYear = new Date(today * DAY_MS).getUTCFullYear()
  for (let y = thisYear; y <= thisYear + 4; y++) {
    const n = dayNumber(y, month, day)
    if (n !== null && n >= today) return { ok: true, day: n }
  }
  return noSuchDate
}

// ---- the sentences ----

const MOVE_RE = /^move (.+)$/
const NEXT_RE = /^set (?:the )?next step for (.+)$/
const NEXT_SHAPE_RE = /^set (?:the )?next step for .+ to .+ on .+$/
const FOLLOW_RES = [/^mark (?:the )?follow ?up with (.+?)(?: as)? done$/, /^(?:the )?follow ?up with (.+?)(?: is)? done$/, /^(?:i )?followed up with (.+)$/]

const list = (items: string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0])

function refuse(say: string, result: string, data = false): Prepared {
  return data ? { kind: 'refuse', say, result, data } : { kind: 'refuse', say, result }
}

function commandsFor(name: string, cfg: ChangesConfig, deps: ChangeDeps): VoiceCommand[] {
  const spoken = (key: string): string => cfg.stages[key as StageKey]
  const stageWords = STAGE_KEYS.map((k): [StageKey, string] => [k, normalise(cfg.stages[k])])

  /** Reads the file, or the line to say when it cannot be. */
  const read = (): { data: Data } | { say: string; result: string } => {
    try {
      return { data: load(cfg, deps) }
    } catch (e) {
      return e instanceof Unavailable && e.message === 'version'
        ? { say: `${name}'s data file is a different version than I expect, so nothing changed.`, result: 'not-available' }
        : { say: `I can't read ${name}'s data file, so nothing changed.`, result: 'not-available' }
    }
  }
  const unreadable = (): Done => ({ say: `I can't read ${name}'s data file, so I sent nothing.`, result: 'not-available' })
  const changedSince = (who: string): Done => ({ say: `${who} changed since I read it, so I sent nothing.`, result: 'changed', data: true })
  const mismatch = (): Done => ({ say: `${name} answered, but not as I asked; check the app.`, result: 'mismatch' })

  const send = async (body: object): Promise<PostResult> => {
    let key: ChangeKey | undefined
    if (cfg.token) {
      // Read fresh for each change; held only for this one request.
      const value = readKey(cfg.token.file, deps.readFile ?? ((p) => readFileSync(p, 'utf8')))
      if (value === null) return { kind: 'no-key' }
      key = { header: cfg.token.header, value }
    }
    try {
      return await (deps.post ?? ((c, b, k) => postChange(c, b, deps.timeoutMs ?? 10_000, k)))(cfg, body, key)
    } catch {
      return { kind: 'reset' }
    }
  }

  const success = (r: PostResult): { before: Row; after: Row } | null => {
    if (r.kind !== 'status' || r.code !== 200 || !isObject(r.json) || r.json.ok !== true || !isObject(r.json.before) || !isObject(r.json.after)) return null
    return { before: r.json.before, after: r.json.after }
  }

  /** What to say when the app did not confirm. `check` says whether the file now holds the new values, the old ones or neither. */
  const failed = (r: PostResult, check: (d: Data) => 'new' | 'old' | 'other'): Done => {
    const say = (s: string, result: string): Done => ({ say: s, result })
    if (r.kind === 'refused') return say(`${name} isn't running, so nothing changed.`, 'not-running')
    if (r.kind === 'no-key' || (r.kind === 'status' && r.code === 401)) return say(`${name}'s change key isn't available, so nothing changed.`, 'no-key')
    if (r.kind === 'status' && r.code !== 500 && r.code !== 200) {
      if (r.code === 400) return say(`${name} refused that change.`, 'refused')
      if (r.code === 404) return say(`${name} couldn't find that entry, or isn't in local mode.`, 'refused')
      if (r.code === 409) return say(`${name} says that entry changed, so nothing was saved.`, 'refused')
      return say(`${name} refused the request.`, 'refused')
    }
    // No answer, or one that cannot be trusted: nothing is resent; the file says what happened.
    // After no answer the app may still be working on it, so the old values do not mean it will not save.
    const noAnswer = r.kind !== 'status'
    const lead = noAnswer ? `${name} didn't answer` : `${name} reported an error`
    const seen = read()
    const found = 'data' in seen ? check(seen.data) : 'other'
    if (found === 'new') return say(`${lead}, but the change is saved.`, 'saved-unconfirmed')
    if (found === 'old') return noAnswer ? say(`${lead} and hasn't saved it yet. It may still save it, so check the app before trying again.`, 'no-answer') : say(`${lead} and nothing changed.`, 'no-answer')
    return say(`${lead}; check the app.`, 'unknown')
  }

  const appOf = (data: Data, id: string): Row | undefined => data.apps.find((a) => a.id === id)
  const contactOf = (data: Data, id: string): Row | undefined => data.contacts.find((c) => c.id === id)

  /** The one application the words name, from the file; a refusal when there is not exactly one. */
  const findApp = (data: Data, heard: string): AppRow | Prepared => {
    const hits = appRows(data).filter((a) => a.names.includes(heard))
    if (!hits.length) return refuse(`I can't find ${heard} in ${name}.`, 'not-found')
    if (hits.length > 1) return refuse(ambiguousApps(hits), 'ambiguous', true)
    if (!ID_RE.test(hits[0].id)) return refuse(`${hits[0].firm} has an id I can't send, so nothing changed.`, 'bad-id', true)
    return hits[0]
  }

  const isRefusal = (v: AppRow | ContactRow | Prepared): v is Prepared => 'kind' in v

  // ---- move the stage ----

  const stageSplits = (said: string): { who: string; key: StageKey }[] => {
    const m = MOVE_RE.exec(bare(said))
    if (!m) return []
    return stageWords.flatMap(([key, words]) => {
      const end = ` to ${words}`
      return m[1].length > end.length && m[1].endsWith(end) ? [{ who: m[1].slice(0, -end.length), key }] : []
    })
  }

  const confirmStage = (said = ''): Prepared => {
    const splits = stageSplits(said)
    if (splits.length !== 1) return refuse("I didn't catch which stage. Say it again.", 'unclear')
    const loaded = read()
    if (!('data' in loaded)) return refuse(loaded.say, loaded.result)
    const found = findApp(loaded.data, splits[0].who)
    if (isRefusal(found)) return found
    const key = splits[0].key
    const current = STAGE_KEYS.find((k) => k === str(found.raw.stage))
    if (!current) return refuse(`${found.firm} is at a stage I don't know, so I can't move it.`, 'unknown-stage', true)
    if (current === key) return key === 'interview' ? refuse('Use the app to add an interview round.', 'refused', true) : refuse(`${found.firm} is already at ${spoken(key)}.`, 'no-change', true)
    const before = snap(found.raw, STAGE_FIELDS)
    const caution = key === 'applied' || current === 'interview' ? ' Undo may not restore every field.' : ''
    const change: Change = {
      data: true,
      readBack: `Move ${found.firm}, ${found.role}, from ${spoken(current)} to ${spoken(key)}.${caution}`,
      apply: async () => {
        const again = read()
        if (!('data' in again)) return unreadable()
        const row = appOf(again.data, found.id)
        if (!row || !sameSnap(snap(row, STAGE_FIELDS), before)) return changedSince(found.firm)
        // A stage change can also set appliedOn and interviewRound, so "nothing changed" checks all five fields.
        const whole = snap(row, APP_FIELDS)
        const r = await send({ change: 'stage', id: found.id, stage: key })
        const ok = success(r)
        if (!ok) return failed(r, (d) => (appOf(d, found.id)?.stage === key ? 'new' : sameSnap(snap(appOf(d, found.id), APP_FIELDS), whole) ? 'old' : 'other'))
        if (val(ok.after.stage) !== key) return mismatch()
        const done: Done = { say: `Done: ${found.firm} is now at ${spoken(key)}.`, result: 'ok', data: true }
        const back = STAGE_KEYS.find((k) => k === val(ok.before.stage))
        if (back && back !== key) done.undo = undoStage(found, key, back, ok.before, ok.after)
        return done
      }
    }
    return { kind: 'confirm', change }
  }

  const undoStage = (found: AppRow, from: StageKey, back: StageKey, was: Row, now: Row): Change => ({
    data: true,
    readBack: `Move ${found.firm}, ${found.role}, back from ${spoken(from)} to ${spoken(back)}.`,
    apply: async () => {
      const again = read()
      if (!('data' in again)) return unreadable()
      const row = appOf(again.data, found.id)
      if (!row || !sameSnap(snap(row, APP_FIELDS), snap(now, APP_FIELDS))) return changedSince(found.firm)
      if (str(row.stage) === back) return { say: `${found.firm} is already at ${spoken(back)}.`, result: 'no-change', data: true }
      const r = await send({ change: 'stage', id: found.id, stage: back })
      const ok = success(r)
      if (!ok) return failed(r, (d) => (appOf(d, found.id)?.stage === back ? 'new' : sameSnap(snap(appOf(d, found.id), APP_FIELDS), snap(now, APP_FIELDS)) ? 'old' : 'other'))
      if (val(ok.after.stage) !== back) return mismatch()
      const was5 = snap(was, APP_FIELDS)
      const got = snap(ok.after, APP_FIELDS)
      const missed = [
        ...(got.appliedOn !== was5.appliedOn ? ['the applied date'] : []),
        ...(got.nextEvent !== was5.nextEvent || got.nextEventOn !== was5.nextEventOn ? ['the next step'] : []),
        ...(got.interviewRound !== was5.interviewRound ? ['the interview round'] : [])
      ]
      return { say: `Done: ${found.firm} is back at ${spoken(back)}${missed.length ? `, but ${list(missed)} did not come back` : ''}.`, result: 'ok', data: true }
    }
  })

  // ---- set the next step ----

  const confirmNext = (said = ''): Prepared => {
    const m = NEXT_RE.exec(bare(said))
    if (!m) return refuse("I didn't catch the next step. Say it again.", 'unclear')
    const loaded = read()
    if (!('data' in loaded)) return refuse(loaded.say, loaded.result)
    const today = londonToday(deps.now())
    const words = m[1].split(' ')
    const splits: { who: string; event: string; apps: AppRow[]; date: Dated }[] = []
    for (let i = 1; i < words.length; i++) {
      if (words[i] !== 'to') continue
      for (let j = i + 2; j < words.length - 1; j++) {
        if (words[j] !== 'on') continue
        const who = words.slice(0, i).join(' ')
        const apps = appRows(loaded.data).filter((a) => a.names.includes(who))
        splits.push({ who, event: words.slice(i + 1, j).join(' '), apps, date: parseDate(words.slice(j + 1).join(' '), today) })
      }
    }
    const valid = splits.filter((s) => s.apps.length && s.date.ok)
    if (valid.length > 1) return refuse("I wasn't sure where the name ends and the next step starts. Say it again.", 'ambiguous')
    if (!valid.length) {
      const named = splits.find((s) => s.apps.length)
      if (named && !named.date.ok) return refuse(named.date.say, 'bad-date')
      const dated = splits.find((s) => s.date.ok) ?? splits[0]
      return refuse(dated ? `I can't find ${dated.who} in ${name}.` : "I didn't catch the next step. Say it again.", 'not-found')
    }
    const pick = valid[0]
    if (pick.apps.length > 1) return refuse(ambiguousApps(pick.apps), 'ambiguous', true)
    const found = pick.apps[0]
    if (!ID_RE.test(found.id)) return refuse(`${found.firm} has an id I can't send, so nothing changed.`, 'bad-id', true)
    const event = pick.event
    if (event.split(' ').length > MAX_EVENT_WORDS || event.length > MAX_EVENT_CHARS) return refuse('Say a shorter next step.', 'too-long')
    const date = (pick.date as { ok: true; day: number }).day
    const iso = isoOf(date)
    const before = snap(found.raw, STAGE_FIELDS)
    const change: Change = {
      data: true,
      readBack: `Set the next step for ${found.firm}, ${found.role}, to ${event} on ${spokenDate(date)}.`,
      apply: async () => {
        const again = read()
        if (!('data' in again)) return unreadable()
        const row = appOf(again.data, found.id)
        if (!row || !sameSnap(snap(row, STAGE_FIELDS), before)) return changedSince(found.firm)
        const r = await send({ change: 'next-step', id: found.id, nextEvent: event, nextEventOn: iso })
        const ok = success(r)
        const hit = (x: unknown, e: string, o: string): boolean => val(own(x, 'nextEvent')) === val(e) && val(own(x, 'nextEventOn')) === val(o)
        if (!ok) return failed(r, (d) => (hit(appOf(d, found.id), event, iso) ? 'new' : sameSnap(snap(appOf(d, found.id), STAGE_FIELDS), before) ? 'old' : 'other'))
        if (!hit(ok.after, event, iso)) return mismatch()
        const done: Done = { say: `Done: the next step for ${found.firm} is ${event} on ${spokenDate(date)}.`, result: 'ok', data: true }
        const undo = undoNext(found, ok.before, ok.after, hit)
        if (undo) done.undo = undo
        return done
      }
    }
    return { kind: 'confirm', change }
  }

  /** Put the old next step back. Not offered when the old values cannot be sent as they are. */
  const undoNext = (found: AppRow, was: Row, now: Row, hit: (x: unknown, e: string, o: string) => boolean): Change | null => {
    const oldEvent = val(was.nextEvent) ?? ''
    const oldOn = val(was.nextEventOn) ?? ''
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(oldOn)
    const dayN = day ? dayNumber(Number(day[1]), Number(day[2]), Number(day[3])) : null
    if (oldEvent.length > 200 || /\p{Cc}/u.test(oldEvent) || (oldOn && dayN === null) || !('nextEvent' in was) || !('nextEventOn' in was)) return null
    const readBack = !oldEvent && !oldOn ? `Clear the next step for ${found.firm}, ${found.role}.` : `Put the next step for ${found.firm}, ${found.role}, back to ${oldEvent || 'no event'}${dayN !== null ? ` on ${spokenDate(dayN)}` : ' with no date'}.`
    const nowSnap = snap(now, APP_FIELDS)
    return {
      data: true,
      readBack,
      apply: async () => {
        const again = read()
        if (!('data' in again)) return unreadable()
        const row = appOf(again.data, found.id)
        if (!row || !sameSnap(snap(row, APP_FIELDS), nowSnap)) return changedSince(found.firm)
        const r = await send({ change: 'next-step', id: found.id, nextEvent: oldEvent, nextEventOn: oldOn })
        const ok = success(r)
        if (!ok) return failed(r, (d) => (hit(appOf(d, found.id), oldEvent, oldOn) ? 'new' : sameSnap(snap(appOf(d, found.id), APP_FIELDS), nowSnap) ? 'old' : 'other'))
        if (!hit(ok.after, oldEvent, oldOn)) return mismatch()
        return { say: `Done: the next step for ${found.firm} is back as it was.`, result: 'ok', data: true }
      }
    }
  }

  // ---- mark a follow-up done ----

  const followName = (said: string): string | null => {
    const s = bare(said)
    for (const re of FOLLOW_RES) {
      const m = re.exec(s)
      if (m) return m[1]
    }
    return null
  }

  const confirmFollow = (said = ''): Prepared => {
    const heard = followName(said)
    if (!heard) return refuse("I didn't catch whose follow-up. Say it again.", 'unclear')
    const loaded = read()
    if (!('data' in loaded)) return refuse(loaded.say, loaded.result)
    const named = contactRows(loaded.data).filter((c) => c.names.includes(heard))
    if (!named.length) return refuse(`I can't find ${heard} in ${name}.`, 'not-found')
    const due = named.filter((c) => val(c.raw.followUpOn) !== null)
    if (!due.length) return refuse(`${named[0].name} has no follow-up set.`, 'no-follow-up', true)
    if (due.length > 1) return refuse(`${due.length} contacts match: ${due.map(withFirm).join(', ')}. Say which, with the full name.`, 'ambiguous', true)
    const found = due[0]
    if (!ID_RE.test(found.id)) return refuse(`${found.name} has an id I can't send, so nothing changed.`, 'bad-id', true)
    const before = snap(found.raw, ['followUpOn'])
    return {
      kind: 'confirm',
      change: {
        data: true,
        readBack: `Mark the follow-up with ${withFirm(found)} as done. This can't be undone by voice.`,
        apply: async () => {
          const again = read()
          if (!('data' in again)) return unreadable()
          const row = contactOf(again.data, found.id)
          if (!row || !sameSnap(snap(row, ['followUpOn']), before)) return changedSince(found.name)
          const r = await send({ change: 'follow-up-done', id: found.id })
          const ok = success(r)
          if (!ok) return failed(r, (d) => (val(contactOf(d, found.id)?.followUpOn) === null ? 'new' : sameSnap(snap(contactOf(d, found.id), ['followUpOn']), before) ? 'old' : 'other'))
          if (val(ok.after.followUpOn) !== null) return mismatch()
          return { say: `Done: the follow-up with ${found.name} is marked done. This can't be undone by voice.`, result: 'ok', data: true }
        }
      }
    }
  }

  return [
    { id: 'app-change-stage', effect: 'change', app: name, phrases: [], run: confirmOnly, hears: (said) => stageSplits(said).length > 0, confirm: confirmStage },
    { id: 'app-change-next', effect: 'change', app: name, phrases: [], run: confirmOnly, hears: (said) => NEXT_SHAPE_RE.test(bare(said)), confirm: confirmNext },
    { id: 'app-change-follow-up', effect: 'change', app: name, phrases: [], run: confirmOnly, hears: (said) => followName(said) !== null, confirm: confirmFollow }
  ]
}

/** The change commands of the apps that have a changes block. A bad block is left out, with a warning saying why. */
export function changeCommands(apps: readonly (AppEntry & { changes?: unknown })[], deps: ChangeDeps, warn: (why: string) => void): VoiceCommand[] {
  return apps.flatMap((app) => {
    if (app.changes === undefined) return []
    const cfg = readChanges(app.changes, (why) => warn(`${app.name}: ${why}`))
    return cfg ? commandsFor(app.name, cfg, deps) : []
  })
}
