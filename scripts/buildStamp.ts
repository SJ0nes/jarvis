// Records which commit and which package-lock.json the build in out/ came from.
// Node built-ins only: scripts that use it run while node_modules may be moved aside.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Stamp = { commit: string; lockHash: string; builtAt: string }

const stampFile = (repo: string): string => join(repo, 'out', 'build-stamp.json')

/** sha256 of package-lock.json. Throws when it cannot be read. */
export const lockHash = (repo: string): string => createHash('sha256').update(readFileSync(join(repo, 'package-lock.json'))).digest('hex')

/** Null when the stamp is missing or not a stamp. */
export function readStamp(repo: string): Stamp | null {
  try {
    const s = JSON.parse(readFileSync(stampFile(repo), 'utf8')) as Record<string, unknown>
    if (typeof s?.commit !== 'string' || typeof s.lockHash !== 'string' || typeof s.builtAt !== 'string') return null
    return { commit: s.commit, lockHash: s.lockHash, builtAt: s.builtAt }
  } catch {
    return null
  }
}

/** Writes out/build-stamp.json for the build now in out/. Throws when it cannot. */
export function writeStamp(repo: string, commit: string): Stamp {
  const stamp: Stamp = { commit, lockHash: lockHash(repo), builtAt: new Date().toISOString() }
  const file = stampFile(repo)
  mkdirSync(join(repo, 'out'), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(stamp))
  renameSync(`${file}.tmp`, file)
  return stamp
}
