// Spoken rundowns of an app's own data file (see voiceCommands.ts and docs/voice-commands.md), answered by code. The
// profile alone says which file, lists and fields are read; heard words only select a command. The file is only read.
// What is said holds the app's data, so a good answer is marked `data` and is never given to a session.
import { readFileSync, statSync } from 'node:fs'
import { localPath, type AppEntry } from './appControl.ts'
import { normalise, type Outcome, type VoiceCommand } from './voiceCommands.ts'

export interface RundownDeps {
  now: () => number
}

interface Join {
  field: string
  list: string
  show: string
  key?: string
}

type Skip = { field: string } & ({ in: unknown[] } | { set: true } | { future: true })

interface Source {
  list: string
  date: string
  name: (string | Join)[]
  what: string
  whatField?: string
  skip?: Skip[]
  minDays?: number
}

interface Count {
  list: string
  by: string
  noun: string
  values: Record<string, string>
}

type Command = { say: string[] } & ({ count: Count } | { due: 'week' | 'overdue' })

interface Rundown {
  file: string
  version: { field: string; is: string | number | boolean }
  timeZone?: string
  commands: Command[]
  due?: Source[]
}

const MAX_BYTES = 5 * 1024 * 1024
const MAX_ITEMS = 5
const MAX_CHARS = 60

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim()

function isZone(zone: string): boolean {
  try {
    return !!new Intl.DateTimeFormat('en-GB', { timeZone: zone })
  } catch {
    return false
  }
}

/** An object with no key but these, so a misspelt one cannot quietly change an answer. */
const isShaped = (v: unknown, ...keys: string[]): v is Record<string, unknown> => isObject(v) && Object.keys(v).every((k) => keys.includes(k))

const isJoin = (v: unknown): boolean => isShaped(v, 'field', 'list', 'show', 'key') && isText(v.field) && isText(v.list) && isText(v.show) && (v.key === undefined || isText(v.key))

const isSkip = (v: unknown): boolean =>
  isShaped(v, 'field', 'in', 'set', 'future') && isText(v.field) && [v.in, v.set, v.future].filter((x) => x !== undefined).length === 1 && (Array.isArray(v.in) || v.set === true || v.future === true)

const isSource = (v: unknown): boolean =>
  isShaped(v, 'list', 'date', 'name', 'what', 'whatField', 'skip', 'minDays') && isText(v.list) && isText(v.date) && isText(v.what) && (v.whatField === undefined || isText(v.whatField)) &&
  Array.isArray(v.name) && v.name.length > 0 && v.name.every((p) => isText(p) || isJoin(p)) &&
  (v.skip === undefined || (Array.isArray(v.skip) && v.skip.every(isSkip))) && (v.minDays === undefined || Number.isInteger(v.minDays))

const isCount = (v: unknown): boolean =>
  isShaped(v, 'list', 'by', 'noun', 'values') && isText(v.list) && isText(v.by) && isText(v.noun) && isObject(v.values) && Object.keys(v.values).length > 0 && Object.values(v.values).every(isText)

function isCommand(v: unknown): boolean {
  if (!isShaped(v, 'say', 'count', 'due') || !Array.isArray(v.say) || !v.say.length || !v.say.every((s) => typeof s === 'string' && normalise(s))) return false
  if (v.count !== undefined) return v.due === undefined && isCount(v.count)
  return v.due === 'week' || v.due === 'overdue'
}

/** What is wrong with an app's rundown; null when it is usable. */
function problem(r: unknown): string | null {
  if (!isObject(r)) return 'rundown must be an object'
  if (!isShaped(r, 'file', 'version', 'timeZone', 'commands', 'due')) return 'rundown has a key that is not known'
  const file = typeof r.file === 'string' ? localPath(r.file) : null
  if (!file || !/\.json$/i.test(file)) return 'file must be a full path on this PC ending .json'
  const v = r.version
  if (!isObject(v) || !isText(v.field) || !['string', 'number', 'boolean'].includes(typeof v.is)) return 'version needs a field and the value it must be'
  if (r.timeZone !== undefined && !(isText(r.timeZone) && isZone(r.timeZone))) return 'timeZone is not a known time zone'
  if (!Array.isArray(r.commands) || !r.commands.length || !r.commands.every(isCommand)) return 'each command needs say phrases, exactly one of count or due (week or overdue) and no unknown key'
  if (r.due !== undefined && !(Array.isArray(r.due) && r.due.every(isSource))) return 'a due source is not complete or has an unknown key'
  if (r.commands.some((c: Command) => 'due' in c) && !(Array.isArray(r.due) && r.due.length)) return 'a due command needs due sources'
  return null
}

/** Why there is no answer; the message is said aloud, so it never holds data, paths or error text. */
class Unavailable extends Error {}

const own = (o: unknown, key: string): unknown => (isObject(o) && Object.hasOwn(o, key) ? o[key] : undefined)
const dig = (data: unknown, path: string): unknown => path.split('.').reduce(own, data)

function listAt(data: unknown, path: string): unknown[] {
  const list = dig(data, path)
  if (!Array.isArray(list)) throw new Unavailable('a list is missing from its data')
  return list
}

/** A list whose rows all lack the property is the wrong list or field, not an empty answer. */
function rowsWith(data: unknown, path: string, property: string): unknown[] {
  const rows = listAt(data, path)
  if (rows.length && !rows.some((row) => isObject(row) && Object.hasOwn(row, property))) throw new Unavailable('its data does not have the fields your rundown names')
  return rows
}

function load(r: Rundown): unknown {
  const path = localPath(r.file)!
  let text: string
  try {
    const found = statSync(path)
    if (!found.isFile()) throw new Unavailable('its data file is not a file')
    if (found.size > MAX_BYTES) throw new Unavailable('its data file is too big')
    text = readFileSync(path, 'utf8')
  } catch (e) {
    throw e instanceof Unavailable ? e : new Unavailable('its data file is missing or cannot be read')
  }
  let data: unknown
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    throw new Unavailable('its data file is not valid json')
  }
  if (dig(data, r.version.field) !== r.version.is) throw new Unavailable('its data is not the version your rundown expects')
  return data
}

/** A value from the data as it may be said: one short line with no control or invisible characters. */
function clean(v: unknown): string {
  if (typeof v !== 'string' && !Number.isFinite(v)) return ''
  const line = String(v).replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/ {2,}/g, ' ').trim()
  return Array.from(line).slice(0, MAX_CHARS).join('').trim()
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

function countLine(data: unknown, c: Count): string {
  // rowsWith has already refused a list with entries but no object among them.
  const rows = rowsWith(data, c.list, c.by).filter(isObject)
  if (!rows.length) return `No ${c.noun}s.`
  const found = new Map<string, number>(Object.keys(c.values).map((k) => [k, 0]))
  let unknown = 0
  for (const row of rows) {
    const value = String(own(row, c.by))
    const n = found.get(value)
    if (n === undefined) unknown++
    else found.set(value, n + 1)
  }
  const parts = [...found].filter(([, n]) => n).map(([k, n]) => `${n} ${c.values[k]}`)
  if (unknown) parts.push(`${unknown} not in your list`)
  return `${plural(rows.length, c.noun)}: ${parts.join(', ')}.`
}

/** A YYYY-MM-DD date as a day number; null for anything else, impossible dates included. */
function dayNumber(v: unknown): number | null {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return new Date(ms).toISOString().slice(0, 10) === v ? ms / 86_400_000 : null
}

/** Today's day number in the zone, or in the PC's own when there is none. */
function today(now: number, timeZone?: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)!.value
  return dayNumber(`${part('year')}-${part('month')}-${part('day')}`)!
}

/** Dates of which not one can be read are written some other way, so they must not read as nothing due. */
function checkDates(rows: unknown[], field: string): void {
  const given = rows.map((row) => own(row, field)).filter((v) => v !== undefined && v !== null && v !== '')
  if (given.length && given.every((v) => dayNumber(v) === null)) throw new Unavailable('its dates are not written as year month day')
}

/** Reads one part of a name from a row; a join's list is checked and indexed once, before any row. */
function namePart(data: unknown, part: string | Join): (row: unknown) => string {
  if (typeof part === 'string') return (row) => clean(own(row, part))
  const byId = new Map<unknown, unknown>()
  for (const other of listAt(data, part.list)) {
    const id = own(other, part.key ?? 'id')
    // The first row with an id is the one named.
    if (id !== undefined && !byId.has(id)) byId.set(id, own(other, part.show))
  }
  return (row) => {
    const id = own(row, part.field)
    return id === undefined || id === null ? '' : clean(byId.get(id))
  }
}

function skipped(row: unknown, s: Skip, now: number): boolean {
  const value = own(row, s.field)
  if ('in' in s) return value !== undefined && s.in.includes(value)
  if ('set' in s) return value !== undefined && value !== null
  const day = dayNumber(value)
  return day !== null && day > now
}

function dueLine(data: unknown, sources: Source[], when: 'week' | 'overdue', now: number): string {
  const items: { days: number; text: string }[] = []
  for (const s of sources) {
    const names = s.name.map((part) => namePart(data, part))
    const rows = rowsWith(data, s.list, s.date)
    checkDates(rows, s.date)
    for (const condition of s.skip ?? []) if ('future' in condition) checkDates(rows, condition.field)
    for (const row of rows) {
      const day = dayNumber(own(row, s.date))
      if (day === null) continue
      const days = day - now
      if (when === 'week' ? days < 0 || days > 7 : days >= 0) continue
      if (s.minDays !== undefined && days < s.minDays) continue
      if (s.skip?.some((condition) => skipped(row, condition, now))) continue
      const what = (s.whatField !== undefined && typeof own(row, s.whatField) === 'string' && clean(own(row, s.whatField))) || s.what
      const ahead = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`
      const text = [...names.map((name) => name(row)), what, days < 0 ? `${plural(-days, 'day')} late` : ahead].filter(Boolean).join(', ')
      items.push({ days, text })
    }
  }
  if (!items.length) return when === 'week' ? 'Nothing is due in the next 7 days.' : 'Nothing is overdue.'
  items.sort((a, b) => a.days - b.days)
  const listed = items.slice(0, MAX_ITEMS).map((i) => i.text)
  if (items.length > MAX_ITEMS) listed.push(`and ${items.length - MAX_ITEMS} more`)
  return `${items.length} ${when === 'week' ? 'due in the next 7 days' : 'overdue'}: ${listed.join('; ')}.`
}

function answer(app: string, r: Rundown, command: Command, now: number): Outcome {
  try {
    const data = load(r)
    const say = 'count' in command ? countLine(data, command.count) : dueLine(data, r.due!, command.due, today(now, r.timeZone))
    return { say, result: 'ok', data: true }
  } catch (e) {
    const why = e instanceof Unavailable ? e.message : 'its data could not be read'
    return { say: `${app} is not available: ${why}.`, result: 'not-available' }
  }
}

/** A phrase that selects two commands selects neither (matchCommand), so say which rundown phrases do nothing. */
export function rundownClashes(commands: readonly VoiceCommand[], warn: (why: string) => void): void {
  const holders = new Map<string, Set<VoiceCommand>>()
  for (const command of commands) {
    for (const phrase of command.phrases.map(normalise)) holders.set(phrase, (holders.get(phrase) ?? new Set()).add(command))
  }
  for (const [phrase, held] of holders) {
    const apps = [...new Set([...held].filter((c) => c.id === 'app-rundown').map((c) => c.app))]
    if (held.size > 1 && apps.length) warn(`${apps.join(', ')}: "${phrase}" does nothing, as more than one command has it`)
  }
}

/** The rundown commands of the apps that have one. A bad rundown is left out, with a warning saying why. */
export function rundownCommands(apps: readonly AppEntry[], deps: RundownDeps, warn: (why: string) => void): VoiceCommand[] {
  return apps.flatMap((app): VoiceCommand[] => {
    if (app.rundown === undefined) return []
    const why = problem(app.rundown)
    if (why) {
      warn(`${app.name}: ${why}`)
      return []
    }
    const r = app.rundown as Rundown
    return r.commands.map((c) => ({ id: 'app-rundown', effect: 'read', app: app.name, phrases: c.say, run: () => answer(app.name, r, c, deps.now()) }))
  })
}
