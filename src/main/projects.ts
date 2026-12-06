// Projects Jarvis manages, read from the Obsidian project map (map/Projects/*.md, one note per project).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Project {
  /** The note's file name without .md, e.g. "Shop app". */
  name: string
  folder: string
  status: string
  /** File holding the project's state of play, relative to its folder ("none" when it has none). */
  progress: string
  liveUsers: string
  /** The command that installs what the project's checks need in a fresh worktree (the note's `setup:` line), if it has one. */
  setup?: string
  /** The note's text after its properties. */
  summary: string
  /** The note's first paragraph after its title, for listings. */
  blurb: string
  /** The note's file. */
  note: string
}

/** First paragraph of a note body, skipping its # title. */
export function blurbOf(summary: string): string {
  const para = summary
    .split(/\r?\n\s*\r?\n/)
    .map((x) => x.trim())
    .find((x) => x && !x.startsWith('#'))
  return (para ?? '').replace(/\s+/g, ' ').slice(0, 240)
}

/** The note's properties block (`key: value` lines between `---` fences), quotes removed. */
export function properties(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const out: Record<string, string> = {}
  if (!m) return out
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (!kv) continue
    let v = kv[2].trim()
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1)
    out[kv[1]] = v
  }
  return out
}

export function readProjects(mapDir: string): Project[] {
  const dir = join(mapDir, 'Projects')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const text = readFileSync(join(dir, f), 'utf8')
      const p = properties(text)
      const summary = text.replace(/^---[\s\S]*?\r?\n---\r?\n?/, '').replace(/Back to \[\[[^\]]*\]\]\.?/, '').trim()
      return {
        name: f.slice(0, -3), folder: p.folder ?? '', status: p.status ?? 'unknown', progress: p.progress ?? 'none', liveUsers: p.live_users ?? 'unknown',
        ...(p.setup ? { setup: p.setup } : {}), summary, blurb: blurbOf(summary), note: join(dir, f)
      }
    })
    .filter((p) => p.folder)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The project's map note, then its progress file cut to `maxChars` from the top (a reason when there is none). */
export function readProgress(p: Project, maxChars = 6000): string {
  const note = p.summary ? `Map note (${p.note}):\n${p.summary.slice(0, 3000)}\n\n` : ''
  return note + gitState(p.folder) + progressFile(p, maxChars)
}

const git = (folder: string, ...args: string[]): string => {
  try {
    return execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

/** How fresh the checkout is, from local refs only (nothing is fetched): the branch, its last commit, and how far
 * the local default branch is behind the remote's as last fetched. A progress file on a stale branch misleads. */
export function gitState(folder: string): string {
  if (!existsSync(join(folder, '.git'))) return ''
  const branch = git(folder, 'rev-parse', '--abbrev-ref', 'HEAD')
  if (!branch) return ''
  const lines = [`Git (local refs; nothing fetched now): on ${branch}, last commit ${git(folder, 'log', '-1', '--format=%cs %s') || 'n/a'}.`]
  const remoteMain = ['origin/main', 'origin/master'].find((r) => git(folder, 'rev-parse', '--verify', '--quiet', r))
  if (remoteMain) {
    let fetched = 'never'
    try {
      fetched = statSync(join(folder, '.git', 'FETCH_HEAD')).mtime.toISOString().slice(0, 10)
    } catch {
      /* never fetched */
    }
    lines.push(`${remoteMain} last commit ${git(folder, 'log', '-1', '--format=%cs', remoteMain)} (last fetched ${fetched}).`)
    const [behind] = git(folder, 'rev-list', '--left-right', '--count', `${remoteMain}...HEAD`).split(/\s+/).map(Number)
    if (behind > 0)
      lines.push(`This checkout is ${behind} commits behind ${remoteMain}: its progress file may be stale. Read the current one with git show ${remoteMain}:<file>, and fetch first if ${remoteMain} may be old.`)
  }
  return lines.join(' ') + '\n\n'
}

export interface NewProject {
  name: string
  folder: string
  what: string
  status?: string
  liveUsers?: string
  progress?: string
}

/** Adds a project note to the map; returns what happened. Never overwrites, never writes into a read-only vault. */
export function addProjectNote(mapDir: string, n: NewProject, vaults: { path: string; access: string }[] = []): string {
  const name = n.name.trim()
  if (!name || /[\\/:*?"<>|\r\n]/.test(name) || name.length > 60) return 'A project name needs 1 to 60 characters with no \\ / : * ? " < > |.'
  if (!existsSync(n.folder)) return `${n.folder} does not exist.`
  const low = (s: string): string => s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  if (vaults.some((v) => v.access === 'read' && (low(mapDir) + '\\').startsWith(low(v.path) + '\\'))) return 'The map is in a read-only vault.'
  const file = join(mapDir, 'Projects', `${name}.md`)
  if (existsSync(file)) return `${name} is already in the map.`
  mkdirSync(join(mapDir, 'Projects'), { recursive: true })
  const one = (s: string | undefined, d: string): string => (s ?? d).replace(/[\r\n'"]/g, ' ').trim() || d
  writeFileSync(
    file,
    `---\ntype: project\nfolder: '${n.folder.replace(/'/g, '')}'\nstatus: ${one(n.status, 'active')}\nlead: none yet\nprogress: "${one(n.progress, 'docs/progress.md')}"\nlive_users: ${one(n.liveUsers, 'unknown')}\n---\n\n# ${name}\n\n${n.what.trim()}\n\nBack to [[Project map]].\n`
  )
  return `Added ${name} to the map (${file}).`
}

/** The project's progress file (the first candidate that exists), or null. */
export function findProgressFile(p: Project): { rel: string; text: string; mtimeMs: number } | null {
  const candidates = [p.progress !== 'none' ? p.progress.split(' ')[0] : '', 'docs/progress.md', 'HANDOFF.md'].filter(Boolean)
  for (const rel of candidates) {
    const file = join(p.folder, rel)
    if (existsSync(file)) return { rel, text: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs }
  }
  return null
}

function progressFile(p: Project, maxChars: number): string {
  const found = findProgressFile(p)
  if (found) return `${found.rel}:\n${found.text.length > maxChars ? found.text.slice(0, maxChars) + '\n[cut: file continues]' : found.text}`
  return `n/a (NO-PROGRESS-FILE): ${p.name} has no docs/progress.md or HANDOFF.md yet.`
}
