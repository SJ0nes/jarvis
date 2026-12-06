import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasToken, loadToken, removeToken, saveToken, tokenShapeOk, TOKEN_FILE, type Crypt } from '../src/main/discordToken.ts'

// A made-up token with the right shape: three dot-separated parts.
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'

const crypt = (available = true): Crypt => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from('enc:' + [...s].reverse().join(''), 'utf8'),
  decryptString: (b) => {
    const t = b.toString('utf8')
    if (!t.startsWith('enc:')) throw new Error('cannot decrypt')
    return [...t.slice(4)].reverse().join('')
  }
})

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-bot-'))

test('token shape: three parts, url-safe, 50 to 120 long, trimmed', () => {
  assert.equal(tokenShapeOk(TOKEN), true)
  assert.equal(tokenShapeOk(`  ${TOKEN}\n`), true)
  assert.equal(tokenShapeOk('short.a.b'), false)
  assert.equal(tokenShapeOk('A'.repeat(60)), false)
  assert.equal(tokenShapeOk('A'.repeat(30) + '.' + 'B'.repeat(40)), false)
  assert.equal(tokenShapeOk(TOKEN + '!'), false)
  assert.equal(tokenShapeOk(TOKEN.replace('.BBBBBB.', ' BBBBBB.')), false)
  assert.equal(tokenShapeOk('A'.repeat(130) + '.b.c'), false)
})

test('save then load round-trips, and the file is neither plaintext nor holds the token', () => {
  const dir = tmp()
  assert.deepEqual(saveToken(dir, `  ${TOKEN} `, crypt()), [])
  assert.equal(hasToken(dir), true)
  assert.equal(loadToken(dir, crypt()), TOKEN)
  const bytes = fs.readFileSync(path.join(dir, TOKEN_FILE))
  assert.notEqual(bytes.toString('utf8'), TOKEN)
  assert.equal(bytes.includes(Buffer.from(TOKEN)), false)
  assert.deepEqual(fs.readdirSync(dir), [TOKEN_FILE])
})

test('a bad shape is refused and nothing is written', () => {
  const dir = tmp()
  const reasons = saveToken(dir, 'not a token', crypt())
  assert.equal(reasons.length, 1)
  assert.equal(hasToken(dir), false)
  assert.ok(!reasons.join(' ').includes('not a token'))
})

test('without Windows encryption the token is not saved, and never as plaintext', () => {
  const dir = tmp()
  assert.deepEqual(saveToken(dir, TOKEN, crypt(false)), ['Windows encryption is not available, so the token was not saved.'])
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('a failing encrypt reports a plain reason and leaves no file behind', () => {
  const dir = tmp()
  const broken: Crypt = { ...crypt(), encryptString: () => { throw new Error(`boom ${TOKEN}`) } }
  const reasons = saveToken(dir, TOKEN, broken)
  assert.equal(reasons.length, 1)
  assert.ok(!reasons[0].includes(TOKEN))
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('missing or corrupt files load as null and never throw', () => {
  const dir = tmp()
  assert.equal(loadToken(dir, crypt()), null)
  assert.equal(loadToken(path.join(dir, 'nope'), crypt()), null)
  fs.writeFileSync(path.join(dir, TOKEN_FILE), Buffer.from([1, 2, 3, 4]))
  assert.equal(loadToken(dir, crypt()), null)
  fs.writeFileSync(path.join(dir, TOKEN_FILE), 'enc:not a token')
  assert.equal(loadToken(dir, crypt()), null)
})

test('saving again replaces the token, and remove deletes it and tolerates a missing file', () => {
  const dir = tmp()
  const other = TOKEN.replace('AAAA', 'DDDD')
  saveToken(dir, TOKEN, crypt())
  saveToken(dir, other, crypt())
  assert.equal(loadToken(dir, crypt()), other)
  removeToken(dir)
  assert.equal(hasToken(dir), false)
  assert.equal(loadToken(dir, crypt()), null)
  assert.doesNotThrow(() => removeToken(dir))
  assert.doesNotThrow(() => removeToken(path.join(dir, 'missing')))
})
