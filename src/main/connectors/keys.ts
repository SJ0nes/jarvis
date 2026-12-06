// Connector keys: kept in their own file in the user's data folder (%APPDATA%\jarvis\connectors.json), never in
// the profile (which is handed to the window and the prompts), never in the repository. Only the main process reads
// them; the window and the Claude sessions only ever learn whether a key is set.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Keys {
  /** Garmin Connect personal API key. */
  garminKey?: string
  /** Trading 212 API key and secret (a newer key comes with a secret; an older one is used alone). */
  t212Key?: string
  t212Secret?: string
  /** Which Trading 212 account the key is for; keys only work for their own. */
  t212Env?: 'live' | 'demo'
  /** Finnhub's free API key: US company news and earnings dates. */
  finnhubKey?: string
}

export interface KeyStatus {
  garmin: boolean
  t212: boolean
  t212Env: 'live' | 'demo'
  finnhub: boolean
}

export const keysFile = (dataDir: string): string => join(dataDir, 'connectors.json')

export function loadKeys(dataDir: string): Keys {
  try {
    const k = JSON.parse(readFileSync(keysFile(dataDir), 'utf8')) as Keys
    return typeof k === 'object' && k ? k : {}
  } catch {
    return {}
  }
}

export function keyStatus(k: Keys): KeyStatus {
  return { garmin: !!k.garminKey, t212: !!k.t212Key, t212Env: k.t212Env === 'demo' ? 'demo' : 'live', finnhub: !!k.finnhubKey }
}

/** Keys pasted from a note or email pick up spaces and line breaks; a key never has any. */
const clean = (s: unknown): string | undefined => {
  if (typeof s !== 'string') return undefined
  const v = s.replace(/\s+/g, '')
  return v.length ? v : undefined
}

/**
 * Applies a change from Settings: a field given as a non-empty string replaces the key, an empty string removes it,
 * a field left out stays. Returns problems, empty when saved.
 */
export function saveKeys(dataDir: string, change: Partial<Record<keyof Keys, string>>): string[] {
  const k = loadKeys(dataDir)
  const errors: string[] = []
  for (const f of ['garminKey', 't212Key', 't212Secret', 'finnhubKey'] as const) {
    if (!(f in change)) continue
    const v = clean(change[f])
    if (v && (v.length < 10 || v.length > 600)) errors.push(`${{ garminKey: 'The Garmin key', t212Key: 'The Trading 212 key', t212Secret: 'The Trading 212 secret', finnhubKey: 'The Finnhub key' }[f]} does not look whole; check you copied all of it.`)
    else if (v) k[f] = v
    else delete k[f]
  }
  if (change.t212Env !== undefined) {
    if (change.t212Env !== 'live' && change.t212Env !== 'demo') errors.push('Pick live or practice for Trading 212.')
    else k.t212Env = change.t212Env
  }
  if (errors.length) return errors
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(keysFile(dataDir), JSON.stringify(k, null, 2), { mode: 0o600 })
  return []
}

export const hasKeysFile = (dataDir: string): boolean => existsSync(keysFile(dataDir))
