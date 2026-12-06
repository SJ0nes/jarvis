// The janitor: notes on a lead's `done` report, from facts the caller read. It only annotates; it never blocks.
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { reportField } from './reportForm.ts'

export interface JanitorInput {
  report: string
  /** Commits on the lead's branch beyond main, or null when it could not be counted. */
  ahead: number | null
  aheadWhy?: string
  cwd: string
  exists?: (absPath: string) => boolean
}

/** Relative file paths named in a line: in backticks, or with a slash and an extension. Absolute, `..` and URLs are skipped. */
function pathsIn(line: string): string[] {
  const found = new Set<string>()
  const add = (raw: string): void => {
    const p = raw.trim().replace(/^\.\//, '').replace(/[.,;:]+$/, '')
    if (!p || /^[a-z][a-z0-9+.-]*:\/\//i.test(p) || /^[a-z]:[\\/]/i.test(p) || isAbsolute(p) || p.startsWith('/') || p.startsWith('\\')) return
    if (p.split(/[\\/]/).includes('..') || /\s/.test(p) || /[*?<>|]/.test(p)) return
    found.add(p)
  }
  const bare = line.replace(/`([^`]+)`/g, (_m, inner: string) => {
    add(inner)
    return ' '
  })
  for (const w of bare.split(/\s+/)) {
    const t = w.replace(/^[("'[]+|[)"'\],;:.]+$/g, '')
    if (/[\\/]/.test(t) && /\.[A-Za-z0-9]+$/.test(t)) add(t)
  }
  return [...found]
}

/** Notes worth a look on a done report; an empty list means nothing stood out. */
export function janitorNotes(i: JanitorInput): string[] {
  const notes: string[] = []
  if (i.ahead === 0) notes.push('no commits: the branch has nothing beyond main')
  else if (i.ahead === null) notes.push(`commits: n/a (${i.aheadWhy ?? 'not counted'})`)
  const checks = reportField(i.report, 'checks')
  if (checks === null || checks === '' || /^(none|n\/a)\b/i.test(checks)) notes.push('no checks reported')
  const has = i.exists ?? existsSync
  const missing = new Set<string>()
  for (const name of ['did', 'checks']) {
    const line = reportField(i.report, name)
    if (line) for (const p of pathsIn(line)) if (!has(join(i.cwd, p))) missing.add(p)
  }
  if (missing.size) notes.push(`named files that do not exist: ${[...missing].slice(0, 10).join(', ')}`)
  return notes
}
