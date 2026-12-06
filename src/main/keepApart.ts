// Keeping side-by-side leads apart: whether two `touches` lists (paths or globs, the Director's guess) overlap, and which
// changed files two running leads of one project share. Pure; core.ts reads git and raises the events.
import { posix } from 'node:path'

/** Every lead keeps its own copy of these, so two leads changing them is no overlap. */
const PER_LEAD = /^(?:docs\/progress\.md$|\.jarvis\/)/i

// Lower case: Windows paths differ only in case.
// Runs of `**` are one `**`.
const parts = (p: string): string[] =>
  p.trim().replace(/\\/g, '/').toLowerCase().split('/').filter((s, i, all) => s && s !== '.' && !(s === '**' && all.slice(0, i).reverse().find((x) => x && x !== '.') === '**'))
const isGlob = (s: string): boolean => /[*?[{]/.test(s)
// A malformed glob compares as a plain name.
const matches = (a: string, b: string): boolean => {
  try {
    return posix.matchesGlob(a, b)
  } catch {
    return false
  }
}
const sameSegment = (a: string, b: string): boolean => a === b || matches(a, b) || matches(b, a)

/** Whether some path could be covered by both. A path ending in a plain name also covers everything under it. */
function meet(a: string[], b: string[], lastA = '', lastB = ''): boolean {
  if (a[0] === '**') return meet(a.slice(1), b, '**', lastB) || (b.length > 0 && meet(a, b.slice(1), lastA, b[0]))
  if (b[0] === '**') return meet(b, a, lastB, lastA)
  if (!a.length || !b.length) {
    if (!a.length && !b.length) return true
    const last = a.length ? lastB : lastA
    return last === '**' || (last !== '' && !isGlob(last))
  }
  return sameSegment(a[0], b[0]) && meet(a.slice(1), b.slice(1), a[0], b[0])
}

/** The entries of `mine` that overlap one of `theirs`, each with their entry when it is written differently. */
export function touchOverlaps(mine: string[], theirs: string[]): string[] {
  const out = new Set<string>()
  for (const m of mine) {
    for (const t of theirs) {
      const a = parts(m)
      const b = parts(t)
      if (!a.length || !b.length || !meet(a, b)) continue
      out.add(a.join('/') === b.join('/') ? a.join('/') : `${m} with ${t}`)
    }
  }
  return [...out]
}

/** What the Director is told when a start's `touches` overlaps running leads of the same project; empty when it does not. */
export function touchWarning(mine: string[] | undefined, others: { id: string; touches?: string[] }[]): string {
  const hits = others.flatMap((o) => {
    const paths = touchOverlaps(mine ?? [], o.touches ?? [])
    return paths.length ? [{ id: o.id, paths }] : []
  })
  if (!hits.length) return ''
  return `Warning: touches overlaps ${hits.map((h) => `${h.id} (${h.paths.join(', ')})`).join('; ')}. It was not refused. If both would edit the same files, tell one to leave them, or next time queue with after: <that lead's id>.`
}

export type Changes = { id: string; project: string; files: string[] }
export type Overlap = { a: string; b: string; project: string; files: string[] }

/** Remembers what has been raised: one overlap per pair of leads per set of shared files. */
export function createOverlapMemory(): { step(leads: Changes[]): Overlap[]; forget(id: string): void } {
  const told = new Map<string, string[]>()
  return {
    step(leads) {
      const sorted = [...leads].sort((x, y) => (x.id < y.id ? -1 : 1))
      const out: Overlap[] = []
      sorted.forEach((a, i) => {
        for (const b of sorted.slice(i + 1)) {
          if (a.project !== b.project) continue
          const theirs = new Set(b.files)
          const files = [...new Set(a.files)].filter((f) => theirs.has(f) && !PER_LEAD.test(f)).sort()
          if (!files.length) continue
          const key = JSON.stringify([a.id, b.id, files])
          if (told.has(key)) continue
          told.set(key, [a.id, b.id])
          out.push({ a: a.id, b: b.id, project: a.project, files })
        }
      })
      return out
    },
    forget(id) {
      for (const [key, pair] of told) if (pair.includes(id)) told.delete(key)
    }
  }
}
