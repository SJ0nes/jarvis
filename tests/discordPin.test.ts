import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  hasPin, pinShapeOk, PinGate, PIN_FAIL_LIMIT, PIN_FILE, PIN_LOCK_MS, PIN_STREAK_LIMIT, removePin, savePin
} from '../src/main/discordPin.ts'
import type { Crypt } from '../src/main/discordToken.ts'

const PIN = '482916'
const OTHER = '135790'

const crypt = (available = true): Crypt => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from('enc:' + [...s].reverse().join(''), 'utf8'),
  decryptString: (b) => {
    const t = b.toString('utf8')
    if (!t.startsWith('enc:')) throw new Error('cannot decrypt')
    return [...t.slice(4)].reverse().join('')
  }
})

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-approval-'))
const setup = (pin = PIN) => {
  const dir = tmp()
  let t = 1_000_000
  assert.deepEqual(savePin(dir, pin, crypt()), [])
  const gate = () => new PinGate({ dataDir: dir, crypt: crypt(), now: () => t })
  return { dir, gate, advance: (ms: number) => { t += ms } }
}

test('pin shape: 6 to 12 digits, trimmed, nothing else', () => {
  assert.equal(pinShapeOk('123456'), true)
  assert.equal(pinShapeOk(' 123456789012\n'), true)
  assert.equal(pinShapeOk('12345'), false)
  assert.equal(pinShapeOk('1234567890123'), false)
  assert.equal(pinShapeOk('12345a'), false)
  assert.equal(pinShapeOk('123 456'), false)
  assert.equal(pinShapeOk(''), false)
})

test('save refuses a bad shape or missing encryption, with reasons that do not quote the PIN', () => {
  const dir = tmp()
  const bad = savePin(dir, '12ab', crypt())
  assert.equal(bad.length, 1)
  assert.equal(hasPin(dir), false)
  const noEnc = savePin(dir, PIN, crypt(false))
  assert.equal(noEnc.length, 1)
  assert.equal(noEnc.join().includes(PIN), false)
  assert.equal(hasPin(dir), false)
})

test('save writes one encrypted blob of hashes only, and removePin clears it', () => {
  const { dir } = setup()
  assert.equal(hasPin(dir), true)
  const raw = fs.readFileSync(path.join(dir, PIN_FILE))
  assert.equal(raw.toString('utf8').includes(PIN), false)
  const plain = crypt().decryptString(raw)
  assert.equal(plain.includes(PIN), false)
  const o = JSON.parse(plain)
  assert.equal(o.v, 1)
  assert.equal(o.len, 6)
  assert.equal(Buffer.from(o.salt, 'base64').length, 16)
  assert.equal(Buffer.from(o.hash, 'base64').length, 32)
  assert.deepEqual([o.fails, o.streak, o.lockedUntil, o.off], [0, 0, 0, false])
  removePin(dir)
  assert.equal(hasPin(dir), false)
})

test('verify: right and wrong, bad shape counts as wrong', () => {
  const { gate } = setup()
  const g = gate()
  assert.equal(g.verify(PIN), 'ok')
  assert.equal(g.verify(` ${PIN} `), 'ok')
  assert.equal(g.verify(OTHER), 'wrong')
  assert.equal(g.verify('abc'), 'wrong')
  assert.deepEqual(g.state(), { set: true, locked: false, lockedUntil: null, off: false })
})

test('5 wrong in a row lock for 15 minutes; locked tries are not counted, even the right PIN is refused, then it unlocks', () => {
  const { gate, advance } = setup()
  const g = gate()
  for (let i = 0; i < PIN_STREAK_LIMIT; i++) assert.equal(g.verify(OTHER), 'wrong')
  assert.equal(g.state().locked, true)
  assert.equal(typeof g.state().lockedUntil, 'number')
  for (let i = 0; i < 20; i++) assert.equal(g.verify(i % 2 ? OTHER : PIN), 'locked')
  assert.equal(g.state().off, false)
  advance(PIN_LOCK_MS - 1)
  assert.equal(g.verify(PIN), 'locked')
  advance(1)
  assert.equal(g.state().locked, false)
  assert.equal(g.verify(PIN), 'ok')
})

test('10 wrong in total switch it off until a new PIN is saved', () => {
  const { dir, gate, advance } = setup()
  const g = gate()
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < PIN_STREAK_LIMIT; i++) g.verify(OTHER)
    advance(PIN_LOCK_MS)
  }
  assert.equal(PIN_FAIL_LIMIT, 10)
  assert.equal(g.state().off, true)
  assert.equal(g.verify(PIN), 'off')
  advance(10 * PIN_LOCK_MS)
  assert.equal(g.verify(PIN), 'off')
  assert.deepEqual(savePin(dir, PIN, crypt()), [])
  assert.equal(g.state().off, false)
  assert.equal(g.verify(PIN), 'ok')
})

test('the counters survive a restart (a new PinGate)', () => {
  const { gate } = setup()
  const a = gate()
  for (let i = 0; i < 4; i++) a.verify(OTHER)
  const b = gate()
  assert.equal(b.verify(OTHER), 'wrong')
  assert.equal(gate().state().locked, true)
  assert.equal(gate().verify(PIN), 'locked')
})

test('a right PIN resets the streak and the fail count', () => {
  const { gate, advance } = setup()
  const g = gate()
  for (let i = 0; i < 4; i++) g.verify(OTHER)
  assert.equal(g.verify(PIN), 'ok')
  for (let i = 0; i < 4; i++) assert.equal(g.verify(OTHER), 'wrong')
  assert.equal(g.state().locked, false)
  assert.equal(g.verify(PIN), 'ok')
  // fails reset too: 12 wrong in total would otherwise have switched it off
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) g.verify(OTHER)
    assert.equal(g.verify(PIN), 'ok')
    advance(1)
  }
  assert.equal(g.state().off, false)
})

test('unset when there is no file; a corrupt file is unset and nothing throws', () => {
  const dir = tmp()
  const g = new PinGate({ dataDir: dir, crypt: crypt() })
  assert.equal(g.verify(PIN), 'unset')
  assert.deepEqual(g.state(), { set: false, locked: false, lockedUntil: null, off: false })
  fs.writeFileSync(path.join(dir, PIN_FILE), 'garbage')
  assert.equal(g.verify(PIN), 'unset')
  fs.writeFileSync(path.join(dir, PIN_FILE), crypt().encryptString('{"v":1}'))
  assert.equal(g.verify(PIN), 'unset')
  assert.equal(g.state().set, false)
})

test('if the counters cannot be saved the attempt fails closed as locked', () => {
  const { dir } = setup()
  let broken = false
  const c: Crypt = { ...crypt(), encryptString: (s) => { if (broken) throw new Error('boom'); return crypt().encryptString(s) } }
  const g = new PinGate({ dataDir: dir, crypt: c })
  assert.equal(g.verify(PIN), 'ok')
  broken = true
  assert.equal(g.verify(PIN), 'locked')
})
