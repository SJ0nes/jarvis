import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { LoginStatus } from '../src/main/claudeLogin.ts'
import { probeLogin, type AuthRunner } from '../src/main/loginProbe.ts'

/** Stands in for the real parser: enough to tell what probeLogin handed over. */
const parse = (stdout: string): LoginStatus => {
  try {
    return { loggedIn: JSON.parse(stdout).loggedIn === true, expiresAt: null }
  } catch {
    return { na: 'stand-in: not JSON' }
  }
}

const SECRET = 'account-field-do-not-leak'
const NOT_RUN = { na: 'claude auth status could not be run' }
const TIMED_OUT = { na: 'claude auth status timed out' }

const exits = (code: number, stdout: string): AuthRunner => () => ({ done: Promise.resolve({ code, stdout }), kill: () => {} })
const settle = (): Promise<void> => new Promise((r) => setImmediate(r))

describe('probeLogin', () => {
  it('passes a logged-in answer to the parser', async () => {
    assert.deepEqual(await probeLogin(parse, exits(0, '{"loggedIn":true}')), { loggedIn: true, expiresAt: null })
  })

  it('still parses the output of a non-zero exit (logged out)', async () => {
    assert.deepEqual(await probeLogin(parse, exits(1, '{"loggedIn":false}')), { loggedIn: false, expiresAt: null })
  })

  it('returns what the parser says about bad JSON', async () => {
    assert.deepEqual(await probeLogin(parse, exits(0, 'not json')), { na: 'stand-in: not JSON' })
  })

  it('gives na for empty output without asking the parser', async () => {
    let asked = false
    const got = await probeLogin((s) => ((asked = true), parse(s)), exits(1, ' \r\n'))
    assert.deepEqual(got, { na: 'claude auth status gave no output' })
    assert.equal(asked, false)
  })

  it('kills the process and gives na after 15 seconds, even if it never ends', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let kills = 0
    let got: LoginStatus | undefined
    void probeLogin(parse, () => ({ done: new Promise(() => {}), kill: () => void kills++ })).then((s) => (got = s))
    t.mock.timers.tick(14_999)
    await settle()
    assert.equal(got, undefined)
    assert.equal(kills, 0)
    t.mock.timers.tick(1)
    await settle()
    assert.deepEqual(got, TIMED_OUT)
    assert.equal(kills, 1)
  })

  it('leaves a finished process alone', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let kills = 0
    await probeLogin(parse, () => ({ done: Promise.resolve({ code: 0, stdout: '{}' }), kill: () => void kills++ }))
    t.mock.timers.tick(60_000)
    await settle()
    assert.equal(kills, 0)
  })

  it('still answers when the kill itself fails', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const got = probeLogin(parse, () => ({
      done: new Promise(() => {}),
      kill: () => {
        throw new Error(SECRET)
      }
    }))
    t.mock.timers.tick(15_000)
    assert.deepEqual(await got, TIMED_OUT)
  })

  it('gives na for a spawn error, thrown or rejected', async () => {
    assert.deepEqual(await probeLogin(parse, () => ({ done: Promise.reject(new Error(SECRET)), kill: () => {} })), NOT_RUN)
    const throws: AuthRunner = () => {
      throw new Error(SECRET)
    }
    assert.deepEqual(await probeLogin(parse, throws), NOT_RUN)
  })

  it('never rejects or leaks output when the parser throws, and logs nothing', async (t) => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => t.mock.method(console, m, () => {}))
    const got = await probeLogin((stdout) => {
      throw new Error(stdout)
    }, exits(0, SECRET))
    assert.deepEqual(got, { na: 'claude auth status could not be read' })
    for (const log of logs) assert.equal(log.mock.callCount(), 0)
  })
})
