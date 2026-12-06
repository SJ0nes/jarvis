// What a lead in a project's main checkout has changed since its task began, measured from a baseline taken then, so
// that what was already uncommitted, or was pulled in, is not counted as the lead's. Read only.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { mainCheckoutGit, parsePorcelain } from './leadWorktree.ts'

const EXCLUDE = '.claude/worktrees/'

/** The checkout as a task found it: HEAD, and a stamp for each file already uncommitted or untracked. */
export type MainBase = { head: string; dirty: Map<string, string> }

type Git = (args: string[]) => Promise<string>

/** Git for the main checkout, which its lead can write: leadWorktree's hardened runner, which re-checks the .git folder
 * and the settings before every call. Null when not safe; throws on git errors. */
const mainGit = (dir: string): Promise<Git | null> => mainCheckoutGit(dir)

async function uncommitted(git: Git): Promise<string[]> {
  const out = await git(['-c', 'core.autocrlf=input', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'])
  return parsePorcelain(out).filter((f) => !f.toLowerCase().startsWith(EXCLUDE))
}

/** The file's change time and size, or "gone". Throws when it cannot be told. */
function stamp(path: string): string {
  try {
    const st = lstatSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'gone'
    throw e
  }
}

/** The baseline to take when a task starts; null when git cannot be read safely. Never rejects. With the same lead's
 * `previous` baseline, only what that one listed and is still unchanged counts as already there: the rest of what is
 * uncommitted is the lead's own work, and stays counted. */
export async function mainBase(projectFolder: string, previous?: Promise<MainBase | null>): Promise<MainBase | null> {
  try {
    const git = await mainGit(projectFolder)
    if (!git) return null
    const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim()
    const dirty = new Map((await uncommitted(git)).map((f) => [f, stamp(join(projectFolder, f))]))
    const before = await previous
    if (before) for (const [f, s] of dirty) if (before.dirty.get(f) !== s) dirty.delete(f)
    return { head, dirty }
  } catch {
    return null
  }
}

/** The files changed since `base`: uncommitted or untracked (unless as the baseline found them), and committed on the
 * checked-out branch since `sinceMs` (the task's start). Merged branches, and commits on a remote-tracking ref (pulled),
 * are not counted. Worktree folders are left out. Null when git cannot be read safely. */
export async function mainChangesSince(projectFolder: string, base: MainBase, sinceMs: number): Promise<string[] | null> {
  try {
    const git = await mainGit(projectFolder)
    if (!git) return null
    const files = (await uncommitted(git)).filter((f) => !base.dirty.has(f) || base.dirty.get(f) !== stamp(join(projectFolder, f)))
    const log = await git(['log', '--no-ext-diff', '--no-textconv', '--first-parent', '--no-merges', '--no-renames', `--since=@${Math.floor(sinceMs / 1000)}`, '--name-only', '--pretty=format:', '-z', `${base.head}..HEAD`, '--not', '--remotes', '--'])
    files.push(...log.split('\0').map((f) => f.replace(/^\n+/, '')))
    return [...new Set(files)].filter((f) => f && !f.toLowerCase().startsWith(EXCLUDE))
  } catch {
    return null
  }
}
