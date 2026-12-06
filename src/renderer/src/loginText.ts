// The words for the Claude login panel and its countdown. A time that was not read is "n/a" with the reason,
// never a made-up number.
import type { LoginState } from '../../main/loginRun.ts'

export interface LoginView {
  loggedIn: boolean | null
  expiresAt: number | null
  msLeft: number | null
  warn: 3 | 1 | null
  /** Why a reading is missing. */
  na: string | null
}

export interface LoginText {
  kind: 'na' | 'out' | 'ok' | 'warn3' | 'warn1' | 'expired'
  text: string
  /** Whether a "Log in" button belongs next to the words. */
  canLogIn: boolean
}

const MINUTE = 60_000

/** "12 days 5 h", "5 h 7 min" or "42 min", rounded down so it never promises more than is left. */
export function timeLeft(ms: number): string {
  const minutes = Math.floor(ms / MINUTE)
  if (minutes < 1) return 'less than a minute'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  if (days) return `${days} day${days === 1 ? '' : 's'}${hours ? ` ${hours} h` : ''}`
  if (hours) return `${hours} h${rest ? ` ${rest} min` : ''}`
  return `${rest} min`
}

const why = (na: string | null): string => (na ?? '').trim().replace(/\.+$/, '') || 'no reason given'

export function loginText(v: LoginView): LoginText {
  if (v.loggedIn === null) return { kind: 'na', text: `Login: n/a (${why(v.na)})`, canLogIn: false }
  if (!v.loggedIn) return { kind: 'out', text: 'Logged out of Claude.', canLogIn: true }
  if (v.msLeft === null || !Number.isFinite(v.msLeft)) return { kind: 'na', text: `Logged in. Time left: n/a (${why(v.na)})`, canLogIn: false }
  if (v.msLeft <= 0) return { kind: 'expired', text: 'Your Claude login has expired.', canLogIn: true }
  const left = timeLeft(v.msLeft)
  if (v.warn === 1) return { kind: 'warn1', text: `Last day! Login expires in ${left}`, canLogIn: true }
  if (v.warn === 3) return { kind: 'warn3', text: `Expires soon: login expires in ${left}`, canLogIn: true }
  return { kind: 'ok', text: `Login expires in ${left}`, canLogIn: false }
}

/** What the panel says for each step of a sign-in. A failure's reason is the fixed sentence from the main process. */
export function stepText(run: LoginState): string {
  switch (run.step) {
    case 'idle':
      return 'Sign in to Claude with a link and a code.'
    case 'starting':
      return 'Getting the sign-in link…'
    case 'link':
      return 'Open this link, sign in, then paste the code below.'
    case 'checking':
      return 'Checking the login…'
    case 'done':
      return 'Logged in.'
    case 'failed':
      return run.reason ?? 'The sign-in failed.'
  }
}
