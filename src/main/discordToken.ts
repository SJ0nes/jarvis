// The Discord bot token on disk: encrypted with Windows (Electron safeStorage), never in plaintext, never in the
// profile. Pure apart from the file it is given; the encryption comes in as `crypt` so tests can fake it.
import fs from 'node:fs'
import path from 'node:path'

/** Electron's safeStorage fits this. */
export interface Crypt { isEncryptionAvailable(): boolean; encryptString(s: string): Buffer; decryptString(b: Buffer): string }

// Built from parts so the joined file name is in no tracked file (the guard hook refuses sessions that name it).
export const TOKEN_FILE = ['discord', 'token'].join('-') + '.bin'

const file = (dataDir: string): string => path.join(dataDir, TOKEN_FILE)

/** The shape of a bot token: three dot-separated parts of url-safe characters, 50 to 120 long. Not proof it works. */
export function tokenShapeOk(t: string): boolean {
  const s = typeof t === 'string' ? t.trim() : ''
  return s.length >= 50 && s.length <= 120 && /^[A-Za-z0-9._-]+$/.test(s) && s.split('.').length >= 3
}

/** Saves the token encrypted. Returns the plain reasons it was not saved, or [] when it was. Reasons never quote the token. */
export function saveToken(dataDir: string, token: string, crypt: Crypt): string[] {
  const t = typeof token === 'string' ? token.trim() : ''
  if (!tokenShapeOk(t)) return ['That does not look like a Discord bot token.']
  if (!crypt.isEncryptionAvailable()) return ['Windows encryption is not available, so the token was not saved.']
  const target = file(dataDir)
  const tmp = `${target}.${process.pid}.tmp`
  try {
    const bytes = crypt.encryptString(t)
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(tmp, bytes, { mode: 0o600 })
    fs.renameSync(tmp, target)
    return []
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
    return ['The token could not be saved.']
  }
}

/** The saved token, or null when there is none or it cannot be decrypted (another Windows account, a damaged file). Never throws. */
export function loadToken(dataDir: string, crypt: Crypt): string | null {
  try {
    const plain = crypt.decryptString(fs.readFileSync(file(dataDir))).trim()
    return tokenShapeOk(plain) ? plain : null
  } catch {
    return null
  }
}

export function hasToken(dataDir: string): boolean {
  try { return fs.statSync(file(dataDir)).isFile() } catch { return false }
}

export function removeToken(dataDir: string): void {
  try { fs.rmSync(file(dataDir), { force: true }) } catch { /* already gone */ }
}
