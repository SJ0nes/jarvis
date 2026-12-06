// What Jarvis knows about the Claude login, as pure logic: whether it is out, when to say so, and when to warn that it is
// about to expire. No I/O and no clock reads (`now` comes in) so every rule can be tested.
import type { LoginStatus } from './claudeLogin.ts'

type WarnDays = 3 | 1

/** Saved as JSON so a restart repeats no notice. Holds nothing else about the account. */
export interface LoginState {
  out: boolean
  outSince: number | null
  /** When the login last came back; transcript failures up to then belong to the outage that ended. */
  inSince: number | null
  expiresAt: number | null
  na: string | null
  /** The last time a status gave a real answer; null means never read. */
  checkedAt: number | null
  /** The expiry value an 'out' notice has been given for. */
  toldOutFor: number | null
  /** The expiry value warned about, and the closest warning given for it. */
  warnedFor: number | null
  warnedDays: WarnDays | null
  /** A transcript failure started this outage and nothing has confirmed it since: a logged-in status alone does not end it. */
  byFailure: boolean
  /** The expiry such an outage began with, or else the first one read during it. */
  baseExpiry: number | null
}

export type LoginAction = { kind: 'out'; line: string } | { kind: 'back'; line: string } | { kind: 'warn'; days: WarnDays; line: string }

export interface LoginStep {
  state: LoginState
  actions: LoginAction[]
}

export interface LoginView {
  /** null: never read. */
  loggedIn: boolean | null
  expiresAt: number | null
  msLeft: number | null
  warn: WarnDays | null
  na: string | null
}

const DAY_MS = 86_400_000
const OUT_LINE = 'The Claude login has stopped working. Press "Log in" on the desk.'
const BACK_LINE = 'The Claude login is back. Nothing more to do.'

const localTime = (at: number): string => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const warnLine = (days: WarnDays, expiresAt: number): string => `The Claude login expires within ${days === 1 ? '1 day' : `${days} days`}, on ${localTime(expiresAt)}. Press "Log in" on the desk to renew it.`
const warnBand = (msLeft: number): WarnDays | null => (msLeft <= DAY_MS ? 1 : msLeft <= 3 * DAY_MS ? 3 : null)
const expired = (expiresAt: number | null, now: number): boolean => expiresAt !== null && expiresAt <= now

export const initialLogin: LoginState = {
  out: false,
  outSince: null,
  inSince: null,
  expiresAt: null,
  na: null,
  checkedAt: null,
  toldOutFor: null,
  warnedFor: null,
  warnedDays: null,
  byFailure: false,
  baseExpiry: null
}

/** Check a parsed saved state; anything malformed gives `initialLogin`, and only the known fields are kept. */
export function loadLogin(json: unknown): LoginState {
  if (typeof json !== 'object' || json === null) return initialLogin
  const o = json as Record<string, unknown>
  const time = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v))
  const { out, outSince, inSince, expiresAt, na, checkedAt, toldOutFor, warnedFor, warnedDays } = o
  if (typeof out !== 'boolean' || !time(outSince) || !time(inSince) || !time(expiresAt) || !time(checkedAt) || !time(toldOutFor) || !time(warnedFor)) return initialLogin
  if (na !== null && typeof na !== 'string') return initialLogin
  if (warnedDays !== null && warnedDays !== 1 && warnedDays !== 3) return initialLogin
  // Absent from states saved by older versions.
  const { byFailure = false, baseExpiry = null } = o
  if (typeof byFailure !== 'boolean' || !time(baseExpiry)) return initialLogin
  return { out, outSince, inSince, expiresAt, na, checkedAt, toldOutFor, warnedFor, warnedDays, byFailure, baseExpiry }
}

/** Mark the login out. The notice is given once per outage, and never twice for the same expiry value. */
function goOut(state: LoginState, since: number): LoginStep {
  if (state.out) return { state, actions: [] }
  const next: LoginState = { ...state, out: true, outSince: since }
  if (state.expiresAt !== null && state.expiresAt === state.toldOutFor) return { state: next, actions: [] }
  return { state: { ...next, toldOutFor: state.expiresAt ?? state.toldOutFor }, actions: [{ kind: 'out', line: OUT_LINE }] }
}

/** A transcript showed a login failure at time `at`. */
export function onFailure(state: LoginState, at: number, now: number): LoginStep {
  if (state.inSince !== null && at <= state.inSince) return { state, actions: [] }
  if (state.out) return { state, actions: [] }
  return goOut({ ...state, byFailure: true, baseExpiry: state.expiresAt }, Math.min(at, now))
}

/** A sign-in started from the desk finished, so the next logged-in status can be believed. */
export function onSignedIn(state: LoginState): LoginStep {
  return { state: state.out ? { ...state, byFailure: false, baseExpiry: null } : state, actions: [] }
}

export function onStatus(state: LoginState, status: LoginStatus, now: number): LoginStep {
  if ('na' in status) return { state: { ...state, na: status.na }, actions: [] }
  const read: LoginState = { ...state, na: null, checkedAt: now }
  // A logged-out answer with no expiry keeps the last one read, so a flapping status cannot repeat its notice.
  if (!status.loggedIn) return goOut({ ...read, expiresAt: status.expiresAt ?? state.expiresAt, byFailure: false, baseExpiry: null }, now)
  const fresh: LoginState = { ...read, expiresAt: status.expiresAt }
  if (expired(status.expiresAt, now)) return goOut(fresh, now)
  if (!state.out) return { state: fresh, actions: [] }
  // The status may only read local credentials, so after a transcript failure only a changed expiry shows a new login.
  if (state.byFailure && (status.expiresAt === null || state.baseExpiry === null || status.expiresAt === state.baseExpiry)) {
    return { state: { ...fresh, baseExpiry: state.baseExpiry ?? status.expiresAt }, actions: [] }
  }
  return { state: { ...fresh, out: false, outSince: null, inSince: now, byFailure: false, baseExpiry: null }, actions: [{ kind: 'back', line: BACK_LINE }] }
}

export function onTick(state: LoginState, now: number): LoginStep {
  const { expiresAt } = state
  if (state.out || expiresAt === null) return { state, actions: [] }
  if (expired(expiresAt, now)) return goOut(state, now)
  const days = warnBand(expiresAt - now)
  const told = state.warnedFor === expiresAt ? state.warnedDays : null
  if (days === null || (told !== null && told <= days)) return { state, actions: [] }
  return { state: { ...state, warnedFor: expiresAt, warnedDays: days }, actions: [{ kind: 'warn', days, line: warnLine(days, expiresAt) }] }
}

export function loginView(state: LoginState, now: number): LoginView {
  const { expiresAt, na } = state
  const loggedIn = state.out || expired(expiresAt, now) ? false : state.checkedAt === null ? null : true
  const msLeft = loggedIn && expiresAt !== null ? expiresAt - now : null
  return { loggedIn, expiresAt, msLeft, warn: msLeft === null ? null : warnBand(msLeft), na: na ?? (loggedIn && expiresAt === null ? 'the CLI gives no expiry' : null) }
}
