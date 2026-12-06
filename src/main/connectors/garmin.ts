// Garmin Connect personal API, read only. The client was ported from an earlier connector of the same API that was
// tested with a real key on 2026-11-17; its database, sealing and scoring were left behind. The user's key is
// swapped for a 24-hour token on each read; the key and token stay in this module's memory only.
import { FetchError, finite, getJson, isList, isObject, type GetOptions } from './http.ts'

const BASE = 'https://personal.connectapi.garmin.com'
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token'
const TIMEOUT_MS = 10_000

export interface GarminSteps { calendarDate: string; totalSteps: number | null }
export interface GarminSleep { id: number; calendarDate: string; sleepTimeSeconds: number | null; sleepStartTimestampGMT: number | null; sleepEndTimestampGMT: number | null }
export interface GarminActivity {
  activityId: number
  activityName: string | null
  activityType: { typeKey: string }
  /** UTC, "YYYY-MM-DD HH:MM:SS". */
  startTimeGMT: string
  /** Seconds. */
  duration: number
  steps: number | null
  isManualActivity: boolean
}

function claimsOf(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return isObject(claims) ? claims : null
  } catch {
    return null
  }
}

/** Swaps the personal API key for a token. Garmin answers with the JWT as plain text, not JSON. */
export async function exchangeKey(key: string, o: GetOptions = {}): Promise<string> {
  const fetcher = o.fetcher ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let response: Response
  let text: string
  try {
    response = await fetcher(BASE + TOKEN_PATH, { method: 'POST', headers: { Accept: '*/*', Authorization: `ApiKey ${key}` }, signal: controller.signal })
    text = await response.text()
  } catch {
    throw new FetchError(controller.signal.aborted ? 'timeout' : 'network')
  } finally {
    clearTimeout(timer)
  }
  if (response.status === 401 || response.status === 403) throw new FetchError('key_rejected', response.status)
  if (response.status === 429) throw new FetchError('rate_limited', 429)
  if (!response.ok) throw new FetchError('http_error', response.status)
  const token = text.trim()
  const claims = claimsOf(token)
  if (typeof claims?.garmin_guid !== 'string' || !finite(claims.exp)) throw new FetchError('bad_response', response.status)
  return token
}

const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
const numOrNull = (v: unknown): boolean => v === null || v === undefined || finite(v)
const isStepsDay = (r: unknown): r is GarminSteps => isObject(r) && isDate(r.calendarDate) && numOrNull(r.totalSteps)
const isNight = (r: unknown): r is GarminSleep =>
  isObject(r) && finite(r.id) && isDate(r.calendarDate) && numOrNull(r.sleepTimeSeconds) && numOrNull(r.sleepStartTimestampGMT) && numOrNull(r.sleepEndTimestampGMT)
const isActivity = (r: unknown): r is GarminActivity =>
  isObject(r) && finite(r.activityId) && isObject(r.activityType) && typeof r.activityType.typeKey === 'string' &&
  typeof r.startTimeGMT === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(r.startTimeGMT) &&
  finite(r.duration) && r.duration >= 0 && typeof r.isManualActivity === 'boolean'

async function list<T>(token: string, path: string, keep: (r: unknown) => r is T, o: GetOptions): Promise<T[]> {
  const rows = await getJson(BASE + path, { Authorization: `Bearer ${token}`, Accept: 'application/json' }, isList, o)
  return rows.filter(keep)
}

/** A YYYY-MM-DD date in the given time zone. */
export function localDate(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}
const addDays = (date: string, n: number): string => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

export interface Health {
  from: string
  to: string
  steps: GarminSteps[]
  sleep: GarminSleep[]
  activities: GarminActivity[]
}

/** Steps, sleep and activities for the last `days` days (at most 28, Garmin's limit for steps per call). */
export async function readHealth(key: string, days: number, now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, o: GetOptions = {}): Promise<Health> {
  const n = Math.min(28, Math.max(1, Math.round(days)))
  const to = localDate(now, timeZone)
  const from = addDays(to, -(n - 1))
  const token = await exchangeKey(key, o)
  const steps = await list(token, `/usersummary-service/stats/steps/daily/${from}/${to}`, isStepsDay, o)
  const sleep = await list(token, `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${from}&endDate=${to}`, isNight, o)
  const activities = await list(token, `/activitylist-service/activities/search/activities?start=0&limit=50&startDate=${from}&endDate=${to}`, isActivity, o)
  return { from, to, steps, sleep, activities }
}

const hm = (sec: number): string => `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min`

/** Health as short plain text for a Claude session; a missing value reads n/a. */
export function healthText(h: Health): string {
  const lines = [`Garmin, ${h.from} to ${h.to}:`]
  const sleepBy = new Map(h.sleep.map((s) => [s.calendarDate, s]))
  const stepsBy = new Map(h.steps.map((s) => [s.calendarDate, s]))
  for (let d = h.to; d >= h.from; d = addDays(d, -1)) {
    const s = sleepBy.get(d)
    const st = stepsBy.get(d)
    lines.push(`- ${d}: sleep ${s?.sleepTimeSeconds ? hm(s.sleepTimeSeconds) : 'n/a (none recorded)'}, steps ${st?.totalSteps ?? 'n/a (none recorded)'}`)
  }
  const acts = h.activities.filter((a) => !a.isManualActivity)
  lines.push(acts.length ? `Activities:\n${acts.map((a) => `- ${a.startTimeGMT.slice(0, 16)} UTC ${a.activityName ?? a.activityType.typeKey} (${a.activityType.typeKey}), ${Math.round(a.duration / 60)} min${a.steps ? `, ${a.steps} steps` : ''}`).join('\n')}` : 'Activities: none recorded.')
  return lines.join('\n')
}
