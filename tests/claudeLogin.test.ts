import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loginFailed, parseAuthStatus } from '../src/main/claudeLogin.ts'

const T1 = '2030-01-01T10:00:00.000Z'
const T2 = '2030-01-01T10:05:00.000Z'
const T3 = '2030-01-01T10:10:00.000Z'
const ms = Date.parse

const failureRecord = (timestamp: string, text = 'Login reached its time limit · Please run /login') => ({
  type: 'assistant',
  isSidechain: false,
  timestamp,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] },
  error: 'authentication_failed',
  isApiErrorMessage: true
})
const failure = (timestamp: string, text?: string) => JSON.stringify(failureRecord(timestamp, text))
const reply = (timestamp: string, model = 'made-up-model', text = 'ok') =>
  JSON.stringify({ type: 'assistant', timestamp, message: { role: 'assistant', model, content: [{ type: 'text', text }] } })
const otherError = (timestamp: string) => JSON.stringify({ ...failureRecord(timestamp), error: 'rate_limit' })

describe('loginFailed', () => {
  it('reads the failed record, whatever its text says', () => {
    assert.equal(loginFailed([failure(T1)]), ms(T1))
    assert.equal(loginFailed([failure(T1, 'OAuth token has expired · Please run /login')]), ms(T1))
  })

  it('returns the latest failure', () => {
    assert.equal(loginFailed([failure(T1), failure(T2)]), ms(T2))
  })

  it('ignores records not newer than since', () => {
    assert.equal(loginFailed([failure(T1)], ms(T2)), null)
    assert.equal(loginFailed([failure(T1)], ms(T1)), null)
    assert.equal(loginFailed([failure(T1), failure(T3)], ms(T2)), ms(T3))
  })

  it('is null once a normal reply follows, and set again by a newer failure', () => {
    assert.equal(loginFailed([failure(T1), reply(T2)]), null)
    assert.equal(loginFailed([failure(T1), reply(T2), failure(T3)]), ms(T3))
  })

  it('does not count synthetic replies or other API errors as recovery', () => {
    assert.equal(loginFailed([failure(T1), reply(T2, '<synthetic>'), otherError(T3)]), ms(T1))
  })

  it('needs the whole structure, not the text', () => {
    assert.equal(loginFailed([otherError(T1)]), null)
    assert.equal(loginFailed([JSON.stringify({ ...failureRecord(T1), isApiErrorMessage: 'true' })]), null)
    assert.equal(loginFailed([JSON.stringify({ ...failureRecord(T1), type: 'user' })]), null)
    assert.equal(loginFailed([reply(T1, 'made-up-model', 'authentication_failed · Please run /login')]), null)
  })

  it('ignores a record quoted inside a user message or tool result', () => {
    const quoted = failure(T1)
    const user = JSON.stringify({ type: 'user', timestamp: T2, message: { role: 'user', content: quoted } })
    const tool = JSON.stringify({ type: 'user', timestamp: T2, message: { role: 'user', content: [{ type: 'tool_result', content: quoted }] }, toolUseResult: failureRecord(T1) })
    assert.equal(loginFailed([user, tool]), null)
  })

  it('skips bad lines, partial lines and records without a readable timestamp', () => {
    const noTime = JSON.stringify({ ...failureRecord(T1), timestamp: undefined })
    const badTime = failure('not a time')
    assert.equal(loginFailed(['', 'null', '7', 'not json', failure(T3).slice(0, 40), noTime, badTime]), null)
    assert.equal(loginFailed([failure(T1), 'not json', noTime, reply(T2).slice(0, 30)]), ms(T1))
    assert.equal(loginFailed([]), null)
  })
})

describe('parseAuthStatus', () => {
  const account = { email: 'made-up-account', orgId: 'made-up-org', orgName: 'Made Up Org' }
  const status = (extra: object) => parseAuthStatus(JSON.stringify({ ...account, ...extra }))

  it('keeps only the two fields when logged in or out', () => {
    assert.deepEqual(status({ loggedIn: true }), { loggedIn: true, expiresAt: null })
    assert.deepEqual(status({ loggedIn: false }), { loggedIn: false, expiresAt: null })
  })

  it('reads an expiry in seconds, milliseconds or ISO form', () => {
    const at = ms(T1)
    for (const loginExpiresAt of [at / 1000, at, T1]) assert.deepEqual(status({ loggedIn: true, loginExpiresAt }), { loggedIn: true, expiresAt: at })
  })

  it('gives a null expiry when it cannot be read', () => {
    for (const loginExpiresAt of [null, 'soon', '12', '', true, {}]) assert.deepEqual(status({ loggedIn: true, loginExpiresAt }), { loggedIn: true, expiresAt: null })
    assert.deepEqual(parseAuthStatus('{"loggedIn":true,"loginExpiresAt":1e999}'), { loggedIn: true, expiresAt: null })
  })

  it('gives a fixed reason for anything else, with none of the input in it', () => {
    const bad = [
      '',
      'made-up-account is not logged in',
      '{"email":"made-up-account",',
      'null',
      '[]',
      '"made-up-account"',
      JSON.stringify(account),
      JSON.stringify({ ...account, loggedIn: 'made-up-account' })
    ]
    const results = bad.map((text) => parseAuthStatus(text))
    const first = results[0]
    assert.ok('na' in first && first.na)
    for (const r of results) assert.deepEqual(r, { na: first.na })
    assert.doesNotMatch(JSON.stringify(results), /made.up/i)
  })
})
