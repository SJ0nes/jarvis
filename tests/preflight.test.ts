import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allOk, checkNode, parseLogin, preflight, type Ran, type Run } from '../src/main/preflight.ts'
import { backupBadProfile, defaultProfile, saveProfile } from '../src/main/profile.ts'

const ok = (out: string): Ran => ({ code: 0, out })
const pc = (answers: Record<string, Ran>): Run => async (args) => answers[args.join(' ')] ?? (args[0] === 'where' ? ok('C:/bin/x.exe') : ok('1.0.0'))
const status = 'claude auth status --json'

test('a ready PC passes every check', async () => {
  const checks = await preflight(pc({ 'node --version': ok('v24.2.0\r\n'), [status]: ok('{"loggedIn":true,"email":"private"}') }))
  assert.equal(allOk(checks), true)
  assert.equal(JSON.stringify(checks).includes('private'), false)
})

test('a missing or old Node.js fails with the install command, and one that cannot be read is n/a', async () => {
  const missing = await checkNode(pc({ 'where node': { code: 1, out: '' } }))
  assert.equal(missing.state, 'fail')
  assert.match(missing.fix!, /winget install OpenJS\.NodeJS\.LTS/)
  assert.equal((await checkNode(pc({ 'node --version': ok('v22.1.0') }))).state, 'fail')
  assert.equal((await checkNode(pc({ 'node --version': ok('v24.1.9') }))).state, 'fail')
  const silent = await checkNode(pc({ 'where node': { code: null, out: '', why: 'it did not answer within 20 seconds' } }))
  assert.equal(silent.state, 'n/a')
  assert.match(silent.detail, /did not answer/)
})

test('sign-in keeps only loggedIn: signed out exits 1, unreadable output is n/a and never repeated', () => {
  assert.equal(parseLogin({ code: 1, out: '{"loggedIn":false}' }).state, 'fail')
  const odd = parseLogin({ code: 2, out: 'account: private' })
  assert.equal(odd.state, 'n/a')
  assert.match(odd.detail, /exit code 2/)
  assert.equal(JSON.stringify(odd).includes('private'), false)
})

test('without Claude Code the sign-in check is n/a and nothing passes as a whole', async () => {
  const checks = await preflight(pc({ 'node --version': ok('v24.2.0'), 'where claude': { code: 1, out: '' } }))
  assert.deepEqual(checks.map((c) => c.state), ['ok', 'ok', 'fail', 'n/a'])
  assert.equal(allOk(checks), false)
})

test('a profile that cannot be used is copied to profile.json.bak; a good one or none is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-preflight-'))
  const bak = join(dir, 'profile.json.bak')
  backupBadProfile(dir)
  assert.equal(existsSync(bak), false)
  assert.deepEqual(saveProfile(dir, { ...defaultProfile(dir, 'C:/home'), name: 'Alex' }), [])
  backupBadProfile(dir)
  assert.equal(existsSync(bak), false)
  writeFileSync(join(dir, 'profile.json'), '{ not json')
  backupBadProfile(dir)
  assert.equal(readFileSync(bak, 'utf8'), '{ not json')
})
