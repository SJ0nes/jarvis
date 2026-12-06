import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { initialLogin, loadLogin, loginView, onFailure, onSignedIn, onStatus, onTick, type LoginState, type LoginStep } from '../src/main/loginState.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The fake clock's start: a local time, so the wording of expiry dates can be checked anywhere. */
const T = new Date(2026, 11, 4, 9, 0).getTime()
const EXP = new Date(2026, 11, 14, 14, 5).getTime()

const kinds = (s: LoginStep): string[] => s.actions.map((a) => (a.kind === 'warn' ? `warn${a.days}` : a.kind))
const line = (s: LoginStep): string => s.actions[0]?.line ?? ''
const signedIn = (expiresAt: number | null, now = T): LoginState => onStatus(initialLogin, { loggedIn: true, expiresAt }, now).state
const restart = (s: LoginState): LoginState => loadLogin(JSON.parse(JSON.stringify(s)))
const has = (s: LoginState, want: Partial<LoginState>): void => assert.deepEqual({ ...s, ...want }, s)
const PRESS = /press "Log in" on the desk/i

describe('loadLogin', () => {
  it('round-trips a saved state', () => {
    const s = onTick(signedIn(EXP), EXP - DAY).state
    assert.deepEqual(restart(s), s)
  })

  it('gives initialLogin for bad input', () => {
    const bad: unknown[] = [undefined, null, 5, 'x', [], {}, { ...initialLogin, out: 'yes' }, { ...initialLogin, expiresAt: 'soon' }, { ...initialLogin, checkedAt: Number.NaN }, { ...initialLogin, na: 3 }, { ...initialLogin, warnedDays: 2 }]
    for (const b of bad) assert.deepEqual(loadLogin(b), initialLogin)
  })

  it('drops anything else about the account', () => {
    assert.deepEqual(loadLogin({ ...initialLogin, account: 'someone' }), initialLogin)
  })
})

describe('onFailure', () => {
  it('goes out and tells once per outage', () => {
    const a = onFailure(initialLogin, T - 1000, T)
    has(a.state, { out: true, outSince: T - 1000 })
    assert.deepEqual(kinds(a), ['out'])
    assert.match(line(a), PRESS)
    const b = onFailure(a.state, T + 1000, T + 2000)
    assert.deepEqual(b.actions, [])
    assert.equal(b.state.outSince, T - 1000)
  })

  it('ignores a failure from before the login came back', () => {
    const out = onStatus(onFailure(initialLogin, T, T).state, { loggedIn: false, expiresAt: null }, T).state
    const back = onStatus(out, { loggedIn: true, expiresAt: null }, T + HOUR).state
    for (const at of [T, T + HOUR]) assert.deepEqual(onFailure(back, at, T + 2 * HOUR), { state: back, actions: [] })
    const again = onFailure(back, T + HOUR + 1, T + 2 * HOUR)
    assert.equal(again.state.out, true)
    assert.deepEqual(kinds(again), ['out'])
  })
})

describe('onStatus', () => {
  it('n/a keeps in or out and records the reason', () => {
    for (const s of [signedIn(EXP), onFailure(initialLogin, T, T).state]) {
      const r = onStatus(s, { na: 'the CLI did not answer' }, T + HOUR)
      assert.deepEqual(r.actions, [])
      assert.deepEqual(r.state, { ...s, na: 'the CLI did not answer' })
    }
  })

  it('logged in with no expiry or a future one means in, and says back after an outage', () => {
    for (const expiresAt of [null, EXP]) {
      const out = onStatus(onStatus(initialLogin, { loggedIn: false, expiresAt: null }, T).state, { na: 'unreadable' }, T).state
      const r = onStatus(out, { loggedIn: true, expiresAt }, T + HOUR)
      has(r.state, { out: false, outSince: null, inSince: T + HOUR, expiresAt, na: null, checkedAt: T + HOUR })
      assert.deepEqual(kinds(r), ['back'])
      assert.match(line(r), /login is back/)
    }
  })

  it('says nothing when it was already in', () => {
    const r = onStatus(signedIn(EXP), { loggedIn: true, expiresAt: EXP }, T + HOUR)
    assert.deepEqual(r.actions, [])
    assert.equal(r.state.inSince, null)
  })

  it('logged out, or an expiry that has passed, means out and tells once', () => {
    for (const status of [{ loggedIn: false, expiresAt: null }, { loggedIn: true, expiresAt: T }, { loggedIn: true, expiresAt: T - 1 }]) {
      const a = onStatus(initialLogin, status, T)
      has(a.state, { out: true, outSince: T })
      assert.deepEqual(kinds(a), ['out'])
      assert.match(line(a), PRESS)
      assert.deepEqual(onStatus(a.state, status, T + HOUR).actions, [])
    }
  })
})

describe('out is not repeated', () => {
  it('stays quiet when status flaps on the same expiry, though the state still goes out', () => {
    const first = onStatus(signedIn(EXP), { loggedIn: false, expiresAt: null }, T + HOUR)
    assert.deepEqual(kinds(first), ['out'])
    const back = onStatus(first.state, { loggedIn: true, expiresAt: EXP }, T + 2 * HOUR).state
    for (const again of [onStatus(back, { loggedIn: false, expiresAt: null }, T + 3 * HOUR), onFailure(back, T + 3 * HOUR, T + 3 * HOUR), onTick(back, EXP)]) {
      assert.equal(again.state.out, true)
      assert.deepEqual(again.actions, [])
    }
  })

  it('tells again after a new expiry', () => {
    const first = onStatus(signedIn(EXP), { loggedIn: false, expiresAt: null }, T + HOUR).state
    const back = onStatus(first, { loggedIn: true, expiresAt: EXP + DAY }, T + 2 * HOUR).state
    assert.deepEqual(kinds(onStatus(back, { loggedIn: false, expiresAt: null }, T + 3 * HOUR)), ['out'])
  })

  it('with no expiry, tells once in each outage', () => {
    let s = signedIn(null)
    for (const n of [1, 3]) {
      const out = onStatus(s, { loggedIn: false, expiresAt: null }, T + n * HOUR)
      assert.deepEqual(kinds(out), ['out'])
      assert.deepEqual(onFailure(out.state, T + n * HOUR + 1, T + n * HOUR + 1).actions, [])
      s = onStatus(out.state, { loggedIn: true, expiresAt: null }, T + (n + 1) * HOUR).state
    }
  })

  it('does not repeat after a restart', () => {
    const out = onTick(signedIn(EXP), EXP).state
    assert.deepEqual(onTick(restart(out), EXP + HOUR).actions, [])
    assert.deepEqual(onStatus(restart(out), { loggedIn: false, expiresAt: null }, EXP + HOUR).actions, [])
    assert.deepEqual(onFailure(restart(out), EXP + HOUR, EXP + HOUR).actions, [])
  })
})

describe('an outage a transcript failure started', () => {
  const IN = (expiresAt: number | null) => ({ loggedIn: true, expiresAt })
  const failed = (from: LoginState): LoginState => onFailure(from, T + 1, T + 1).state

  it('is not ended by a logged-in status on the same expiry, and is told once', () => {
    for (const expiresAt of [null, EXP]) {
      let s = failed(signedIn(expiresAt))
      for (const n of [1, 2]) {
        const r = onStatus(s, IN(expiresAt), T + n * HOUR)
        assert.equal(r.state.out, true)
        assert.deepEqual(r.actions, [])
        const again = onFailure(restart(r.state), T + n * HOUR + 1, T + n * HOUR + 1)
        assert.deepEqual(again.actions, [])
        s = again.state
      }
    }
  })

  it('ends once the status has said logged out and then logged in', () => {
    const out = onStatus(failed(signedIn(null)), { loggedIn: false, expiresAt: null }, T + HOUR).state
    assert.deepEqual(kinds(onStatus(restart(out), IN(null), T + 2 * HOUR)), ['back'])
  })

  it('ends on a different expiry; with none known the first seen is the baseline', () => {
    assert.deepEqual(kinds(onStatus(failed(signedIn(EXP)), IN(EXP + DAY), T + HOUR)), ['back'])
    assert.equal(onStatus(failed(signedIn(EXP)), IN(null), T + HOUR).state.out, true)
    const first = onStatus(failed(signedIn(null)), IN(EXP), T + HOUR)
    assert.equal(first.state.out, true)
    const same = onStatus(restart(first.state), IN(EXP), T + 2 * HOUR)
    assert.equal(same.state.out, true)
    assert.deepEqual(kinds(onStatus(same.state, IN(EXP + DAY), T + 3 * HOUR)), ['back'])
  })

  it('ends after a sign-in confirmed from the desk', () => {
    const confirmed = onSignedIn(failed(signedIn(null))).state
    assert.deepEqual(kinds(onStatus(restart(confirmed), IN(null), T + HOUR)), ['back'])
    assert.deepEqual(onSignedIn(signedIn(EXP)).state, signedIn(EXP))
  })

  it('loads a state saved without the newer fields', () => {
    const old: Record<string, unknown> = { ...signedIn(EXP) }
    delete old.byFailure
    delete old.baseExpiry
    assert.deepEqual(loadLogin(old), signedIn(EXP))
  })
})

describe('onTick', () => {
  it('goes out when the expiry passes', () => {
    const r = onTick(signedIn(EXP), EXP)
    has(r.state, { out: true, outSince: EXP })
    assert.deepEqual(kinds(r), ['out'])
    assert.deepEqual(onTick(r.state, EXP + HOUR).actions, [])
  })

  it('warns once at 3 days and once at 1 day, with the local expiry date and time', () => {
    let s = signedIn(EXP)
    const at = (now: number): LoginStep => {
      const r = onTick(s, now)
      s = r.state
      return r
    }
    assert.deepEqual(at(EXP - 3 * DAY - 1).actions, [])
    const three = at(EXP - 3 * DAY)
    assert.deepEqual(kinds(three), ['warn3'])
    assert.match(line(three), /14 Dec 2026.*14:05/)
    assert.match(line(three), PRESS)
    assert.deepEqual(at(EXP - 2 * DAY).actions, [])
    const one = at(EXP - DAY)
    assert.deepEqual(kinds(one), ['warn1'])
    assert.match(line(one), /14 Dec 2026.*14:05/)
    assert.deepEqual(at(EXP - HOUR).actions, [])
  })

  it('gives only the 1-day warning when already under a day', () => {
    const r = onTick(signedIn(EXP), EXP - HOUR)
    assert.deepEqual(kinds(r), ['warn1'])
    assert.deepEqual(onTick(r.state, EXP - HOUR + 1).actions, [])
  })

  it('re-arms both warnings for a new expiry', () => {
    const warned = onTick(signedIn(EXP), EXP - HOUR).state
    const next = EXP + 30 * DAY
    const renewed = onStatus(warned, { loggedIn: true, expiresAt: next }, EXP - HOUR).state
    const three = onTick(renewed, next - 2 * DAY)
    assert.deepEqual(kinds(three), ['warn3'])
    assert.deepEqual(kinds(onTick(three.state, next - HOUR)), ['warn1'])
  })

  it('does not repeat a warning after a restart', () => {
    const three = onTick(signedIn(EXP), EXP - 2 * DAY).state
    assert.deepEqual(onTick(restart(three), EXP - 2 * DAY + HOUR).actions, [])
    const one = onTick(restart(three), EXP - HOUR)
    assert.deepEqual(kinds(one), ['warn1'])
    assert.deepEqual(onTick(restart(one.state), EXP - HOUR + 1).actions, [])
  })

  it('does nothing with no expiry, or while out', () => {
    assert.deepEqual(onTick(signedIn(null), T + 400 * DAY).actions, [])
    const out = onStatus(signedIn(EXP), { loggedIn: false, expiresAt: null }, T).state
    assert.deepEqual(onTick(out, EXP - HOUR).actions, [])
  })
})

describe('loginView', () => {
  it('says never read rather than guessing', () => {
    const empty = { loggedIn: null, expiresAt: null, msLeft: null, warn: null, na: null }
    assert.deepEqual(loginView(initialLogin, T), empty)
    assert.deepEqual(loginView(onStatus(initialLogin, { na: 'unreadable' }, T).state, T), { ...empty, na: 'unreadable' })
  })

  it('shows the time left and the warning band', () => {
    const s = signedIn(EXP)
    assert.deepEqual(loginView(s, EXP - 5 * DAY), { loggedIn: true, expiresAt: EXP, msLeft: 5 * DAY, warn: null, na: null })
    assert.equal(loginView(s, EXP - 3 * DAY).warn, 3)
    assert.equal(loginView(s, EXP - DAY).warn, 1)
    assert.deepEqual(loginView(signedIn(null), T), { loggedIn: true, expiresAt: null, msLeft: null, warn: null, na: 'the CLI gives no expiry' })
  })

  it('shows logged out when out, or once the expiry has passed before any tick', () => {
    const gone = { loggedIn: false, expiresAt: EXP, msLeft: null, warn: null, na: null }
    assert.deepEqual(loginView(signedIn(EXP), EXP), gone)
    assert.deepEqual(loginView(onFailure(signedIn(EXP), T + 1, T + 1).state, T + HOUR), gone)
    assert.equal(loginView(onFailure(initialLogin, T, T).state, T).loggedIn, false)
  })
})
