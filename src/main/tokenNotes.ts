// Notes from each token debrief, kept in the user's vault map so the next brainstorm can read them.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isUnder } from './profile.ts'

export interface TokenNoteItem { text: string; repeat: boolean }
export interface TokenNoteEntry { summary?: string; lessons: TokenNoteItem[]; proposals: TokenNoteItem[] }

const MAX_READ = 12_000
const HEADER = '# Token efficiency notes\n\nLessons and proposed changes from each token debrief, newest last.\n'

export const tokenNotesPath = (mapDir: string): string => join(mapDir, 'Research', 'Token efficiency notes.md')

/** The earlier notes; a long file is cut to its last 12,000 characters at an entry heading. */
export function readTokenNotes(mapDir: string): string {
  const path = tokenNotesPath(mapDir)
  if (!existsSync(path)) return `No token notes yet. They will be saved at ${path}.`
  const text = readFileSync(path, 'utf8')
  if (text.length <= MAX_READ) return text
  const tail = text.slice(-MAX_READ)
  const cut = tail.indexOf('\n## ')
  const kept = cut >= 0 ? tail.slice(cut + 1) : tail
  return `(Older entries were left out; the full file is at ${path}.)\n${kept}`
}

const one = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()
const local = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** Appends one dated entry to the notes; never overwrites, never writes into a read-only vault. */
export function addTokenNotes(mapDir: string, e: TokenNoteEntry, now: Date, vaults: { path: string; access: string }[] = []): string {
  const lessons = e.lessons.filter((i) => one(i.text))
  const proposals = e.proposals.filter((i) => one(i.text))
  if (!lessons.length && !proposals.length) return 'Nothing saved: give at least one lesson or proposal.'
  if (vaults.some((v) => v.access === 'read' && isUnder(mapDir, v.path))) return 'Nothing saved: the map is in a read-only vault.'
  const path = tokenNotesPath(mapDir)
  mkdirSync(join(mapDir, 'Research'), { recursive: true })
  if (!existsSync(path)) writeFileSync(path, HEADER)
  const mark = (i: TokenNoteItem): string => `- (${i.repeat ? 'repeat' : 'new'}) ${one(i.text)}\n`
  const summary = e.summary && one(e.summary) ? `${one(e.summary)}\n\n` : ''
  appendFileSync(path, `\n## ${local(now)}\n\n${summary}### Lessons\n${lessons.map(mark).join('')}\n### Proposals\n${proposals.map(mark).join('')}`)
  const fresh = proposals.filter((i) => !i.repeat).map((i) => one(i.text))
  return `Saved to ${path}. ${fresh.length ? `New proposals: ${fresh.join('; ')}` : 'No new proposals; all were repeats.'}`
}
