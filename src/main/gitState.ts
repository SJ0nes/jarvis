// A read-only look at a project's git state, for the "safe to shut down" reading. Never takes the index lock
// (--no-optional-locks), never goes through a shell, and gives up after a timeout rather than hang the screen.
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { SAFE, checkoutGit, cleanEnv, parsePorcelain, type GitRunner } from './leadWorktree.ts'

export { parsePorcelain }

export interface GitFacts {
  repo: boolean
  dirty: string[]
  /** Newest change time among the dirty paths; null with dirty files means some file's time could not be read. */
  newestDirtyMs: number | null
  /** Time of the last commit; null when there is none. */
  headMs: number | null
  error?: string
}

const MAX_STAT = 200

interface Ran {
  ok: boolean
  out: string
  err: string
  timedOut: boolean
}

function git(folder: string, args: string[], timeoutMs: number): Promise<Ran> {
  return new Promise((resolve) => {
    execFile('git', [...SAFE, ...args], { cwd: folder, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: cleanEnv() }, (e, stdout, stderr) => {
      const killed = !!e && (e as { killed?: boolean }).killed === true
      resolve({ ok: !e, out: String(stdout), err: String(stderr) || (e ? e.message : ''), timedOut: killed })
    })
  })
}

/** Runs one command through the hardened runner, in the `Ran` shape. */
async function viaRunner(run: GitRunner, args: string[], timeoutMs: number): Promise<Ran> {
  try {
    return { ok: true, out: await run(args, timeoutMs), err: '', timedOut: false }
  } catch (e) {
    const x = e as { killed?: boolean; stderr?: unknown; message?: unknown }
    return { ok: false, out: '', err: String(x.stderr || '') || String(x.message ?? ''), timedOut: x.killed === true }
  }
}

/** Reads a lead's folder through the hardened runner only: a setting the lead set cannot make Jarvis run anything. */
export async function readGit(folder: string, timeoutMs = 5000): Promise<GitFacts> {
  const none: GitFacts = { repo: false, dirty: [], newestDirtyMs: null, headMs: null }
  const fail = (r: Ran): GitFacts => ({ ...none, error: r.timedOut ? `git timed out after ${Math.round(timeoutMs / 1000)}s` : r.err.trim().split('\n')[0] || 'git failed' })
  let hasGit = true
  try {
    lstatSync(join(folder, '.git'))
  } catch {
    hasGit = false
  }
  if (!hasGit) {
    // No .git of its own: not a repository (as before), or a folder inside one, which is not read.
    const up = await git(folder, ['rev-parse', '--show-toplevel'], timeoutMs)
    if (up.ok) return { ...none, error: 'the folder is not the top of its repository' }
    return /not a git repository/i.test(up.err) ? none : fail(up)
  }
  const safeGit = await checkoutGit(folder)
  if (!safeGit) return { ...none, error: 'its settings are not known to be harmless' }
  const st = await viaRunner(safeGit, ['-c', 'core.autocrlf=input', 'status', '--porcelain=v1', '-z', '-uall'], timeoutMs)
  if (!st.ok) return /not a git repository/i.test(st.err) ? none : fail(st)
  const root = await viaRunner(safeGit, ['rev-parse', '--show-toplevel'], timeoutMs)
  if (!root.ok) return fail(root)
  const log = await viaRunner(safeGit, ['log', '--no-ext-diff', '--no-textconv', '-1', '--format=%ct'], timeoutMs)
  let headMs: number | null = null
  if (log.ok) {
    const secs = Number(log.out.trim())
    if (log.out.trim() && Number.isFinite(secs)) headMs = secs * 1000
  } else if (!/does not have any commits|unknown revision|bad default revision/i.test(log.err)) return fail(log)
  const dirty = parsePorcelain(st.out)
  let newest: number | null = null
  if (dirty.length > 0) {
    const top = root.out.trim()
    const times = await Promise.all(
      dirty.slice(0, MAX_STAT).map((p) =>
        stat(join(top, p.replace(/\/$/, ''))).then(
          (s) => s.mtimeMs,
          () => null
        )
      )
    )
    // One unreadable path (a deleted file) means the newest time cannot be known.
    // Likewise past the cap: the paths not checked could be newer.
    newest = times.some((t) => t === null) || dirty.length > MAX_STAT ? null : Math.max(...(times as number[]))
  }
  return { repo: true, dirty, newestDirtyMs: newest, headMs }
}
