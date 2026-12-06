import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loginText, stepText, timeLeft, type LoginView } from '../src/renderer/src/loginText.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const base: LoginView = { loggedIn: true, expiresAt: null, msLeft: 12 * DAY + 5 * HOUR, warn: null, na: null }

test('unknown login state is n/a with the reason', () => {
  const t = loginText({ ...base, loggedIn: null, msLeft: null, na: 'The status check failed.' })
  assert.deepEqual(t, { kind: 'na', text: 'Login: n/a (The status check failed)', canLogIn: false })
})

test('logged in with no expiry reading is n/a with the reason, never a number', () => {
  const t = loginText({ ...base, msLeft: null, na: 'no expiry date found' })
  assert.deepEqual(t, { kind: 'na', text: 'Logged in. Time left: n/a (no expiry date found)', canLogIn: false })
  assert.equal(loginText({ ...base, msLeft: Number.NaN }).text, 'Logged in. Time left: n/a (no reason given)')
  // A warning level without a reading must not invent a time.
  assert.equal(loginText({ ...base, msLeft: null, warn: 1 }).kind, 'na')
})

test('logged out says so and offers to log in', () => {
  assert.deepEqual(loginText({ ...base, loggedIn: false, msLeft: null }), { kind: 'out', text: 'Logged out of Claude.', canLogIn: true })
})

test('days and hours left', () => {
  assert.deepEqual(loginText(base), { kind: 'ok', text: 'Login expires in 12 days 5 h', canLogIn: false })
  assert.equal(timeLeft(DAY), '1 day')
  assert.equal(timeLeft(DAY + HOUR + 59 * 60_000), '1 day 1 h')
  assert.equal(timeLeft(5 * HOUR + 7 * 60_000), '5 h 7 min')
  assert.equal(timeLeft(5 * HOUR), '5 h')
  assert.equal(timeLeft(42 * 60_000), '42 min')
  assert.equal(timeLeft(30_000), 'less than a minute')
})

test('the 3 day warning is worded as one and offers to log in', () => {
  const t = loginText({ ...base, msLeft: 2 * DAY + 4 * HOUR, warn: 3 })
  assert.deepEqual(t, { kind: 'warn3', text: 'Expires soon: login expires in 2 days 4 h', canLogIn: true })
})

test('the 1 day warning is worded differently and offers to log in', () => {
  const t = loginText({ ...base, msLeft: 20 * HOUR, warn: 1 })
  assert.deepEqual(t, { kind: 'warn1', text: 'Last day! Login expires in 20 h', canLogIn: true })
})

test('a passed expiry says expired and offers to log in', () => {
  for (const msLeft of [0, -HOUR]) {
    assert.deepEqual(loginText({ ...base, msLeft, warn: 1 }), { kind: 'expired', text: 'Your Claude login has expired.', canLogIn: true })
  }
})

test('each sign-in step has plain words', () => {
  const run = { url: null, reason: null }
  assert.equal(stepText({ ...run, step: 'idle' }), 'Sign in to Claude with a link and a code.')
  assert.equal(stepText({ ...run, step: 'starting' }), 'Getting the sign-in link…')
  assert.equal(stepText({ ...run, step: 'link' }), 'Open this link, sign in, then paste the code below.')
  assert.equal(stepText({ ...run, step: 'checking' }), 'Checking the login…')
  assert.equal(stepText({ ...run, step: 'done' }), 'Logged in.')
  assert.equal(stepText({ ...run, step: 'failed', reason: 'The sign-in could not be started.' }), 'The sign-in could not be started.')
  assert.equal(stepText({ ...run, step: 'failed' }), 'The sign-in failed.')
})
