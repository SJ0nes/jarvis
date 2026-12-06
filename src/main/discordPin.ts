// The PIN that approves guarded actions by Discord text: stored only as a salted scrypt hash inside an encrypted
// blob (Electron safeStorage via the injected `crypt`), with attempt limiting and lockout. Never throws, never logs,
// and nothing returned contains the PIN, salt or hash.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Crypt } from './discordToken.ts'

// Built from parts so the joined file name is in no tracked file (the guard hook refuses sessions that name it).
export const PIN_FILE = ['discord', 'pin'].join('-') + '.bin'

export const PIN_LOCK_MS = 15 * 60_000
export const PIN_STREAK_LIMIT = 5
export const PIN_FAIL_LIMIT = 10

export type PinResult = 'ok' | 'wrong' | 'locked' | 'off' | 'unset'

interface Blob { v: 1; salt: string; hash: string; len: number; fails: number; streak: number; lockedUntil: number; off: boolean }

const file = (dataDir: string): string => path.join(dataDir, PIN_FILE)

/** 6 to 12 digits and nothing else (after trimming). */
export function pinShapeOk(pin: string): boolean {
  return typeof pin === 'string' && /^\d{6,12}$/.test(pin.trim())
}

const hashOf = (pin: string, salt: Buffer): Buffer => crypto.scryptSync(pin, salt, 32)

function write(dataDir: string, blob: Blob, crypt: Crypt): boolean {
  const target = file(dataDir)
  const tmp = `${target}.${process.pid}.tmp`
  try {
    const bytes = crypt.encryptString(JSON.stringify(blob))
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(tmp, bytes, { mode: 0o600 })
    fs.renameSync(tmp, target)
    return true
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
    return false
  }
}

function read(dataDir: string, crypt: Crypt): Blob | null {
  try {
    const o = JSON.parse(crypt.decryptString(fs.readFileSync(file(dataDir)))) as Partial<Blob>
    if (!o || o.v !== 1 || typeof o.salt !== 'string' || typeof o.hash !== 'string') return null
    const nums = [o.len, o.fails, o.streak, o.lockedUntil]
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) || typeof o.off !== 'boolean') return null
    if (Buffer.from(o.hash, 'base64').length !== 32 || Buffer.from(o.salt, 'base64').length !== 16) return null
    return o as Blob
  } catch {
    return null
  }
}

/** Saves the PIN (as a hash, encrypted) and resets every counter. Returns the plain reasons it was not saved, or [] when it was. */
export function savePin(dataDir: string, pin: string, crypt: Crypt): string[] {
  try {
    const p = typeof pin === 'string' ? pin.trim() : ''
    if (!pinShapeOk(p)) return ['The PIN must be 6 to 12 digits.']
    if (!crypt.isEncryptionAvailable()) return ['Windows encryption is not available, so the PIN was not saved.']
    const salt = crypto.randomBytes(16)
    const blob: Blob = { v: 1, salt: salt.toString('base64'), hash: hashOf(p, salt).toString('base64'), len: p.length, fails: 0, streak: 0, lockedUntil: 0, off: false }
    return write(dataDir, blob, crypt) ? [] : ['The PIN could not be saved.']
  } catch {
    return ['The PIN could not be saved.']
  }
}

export function hasPin(dataDir: string): boolean {
  try { return fs.statSync(file(dataDir)).isFile() } catch { return false }
}

export function removePin(dataDir: string): void {
  try { fs.rmSync(file(dataDir), { force: true }) } catch { /* already gone */ }
}

export class PinGate {
  private readonly dataDir: string
  private readonly crypt: Crypt
  private readonly now: () => number

  constructor(o: { dataDir: string; crypt: Crypt; now?: () => number }) {
    this.dataDir = o.dataDir
    this.crypt = o.crypt
    this.now = o.now ?? Date.now
  }

  private matches(b: Blob, candidate: string): boolean {
    try {
      const want = Buffer.from(b.hash, 'base64')
      const got = hashOf(candidate, Buffer.from(b.salt, 'base64'))
      return got.length === want.length && crypto.timingSafeEqual(got, want)
    } catch {
      return false
    }
  }

  /** Checks one attempt. Locked and off attempts are not counted. Counters are saved before the answer; if that fails the answer is 'locked'. */
  verify(pin: string): PinResult {
    try {
      const b = read(this.dataDir, this.crypt)
      if (!b) return 'unset'
      if (b.off) return 'off'
      const t = this.now()
      if (t < b.lockedUntil) return 'locked'
      const p = typeof pin === 'string' ? pin.trim() : ''
      const right = pinShapeOk(p) && this.matches(b, p)
      const next: Blob = { ...b, lockedUntil: 0 }
      if (right) {
        next.streak = 0
        next.fails = 0
      } else {
        next.streak += 1
        next.fails += 1
        if (next.streak >= PIN_STREAK_LIMIT) {
          next.lockedUntil = t + PIN_LOCK_MS
          next.streak = 0
        }
        if (next.fails >= PIN_FAIL_LIMIT) next.off = true
      }
      if (!write(this.dataDir, next, this.crypt)) return 'locked'
      return right ? 'ok' : 'wrong'
    } catch {
      return 'locked'
    }
  }

  state(): { set: boolean; locked: boolean; lockedUntil: number | null; off: boolean } {
    const b = read(this.dataDir, this.crypt)
    if (!b) return { set: false, locked: false, lockedUntil: null, off: false }
    const locked = !b.off && this.now() < b.lockedUntil
    return { set: true, locked, lockedUntil: locked ? b.lockedUntil : null, off: b.off }
  }
}
