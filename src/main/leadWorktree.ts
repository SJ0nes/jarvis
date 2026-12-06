// Creates, or reuses, the git worktree a lead works in: <project>/.claude/worktrees/<wt> on branch jarvis/<wt>,
// started from the tip of main (or master). Git runs with hooks switched off, like the guard's own git calls.
// A reused folder is one the lead controls, so before any git runs in it the link to the project is checked and git
// then runs with no system or global config, no GIT_* variables, and only harmless settings (like the guard's worktreeClean).
// The link and settings are checked again before every git call, since the lead can change them at any time.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** A hardened git runner: stdout, or throws. `timeoutMs` defaults to 15 s. */
export type GitRunner = (args: string[], timeoutMs?: number) => Promise<string>

/** Paths from `status --porcelain=v1 -z`: "XY path", and a rename or copy is followed by its old path, which is skipped. */
export function parsePorcelain(out: string): string[] {
  const parts = out.split('\0')
  const paths: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p.length < 4) continue
    paths.push(p.slice(3))
    if (p[0] === 'R' || p[0] === 'C' || p[1] === 'R' || p[1] === 'C') i++
  }
  return paths
}

/** Test use only: `afterCheck` runs once, right after hardenedGit's first check passes. */
export const testHooks: { afterCheck?: () => void } = {}

export type WorktreeResult = { cwd: string; branch: string; created: boolean } | { error: string }

export const SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`, '-c', 'core.untrackedCache=false']
const EXCLUDE_LINE = '.claude/worktrees/'
const TICKET_DIR = '.jarvis'
const TICKET_FILE = 'ticket.md'
const TICKET_EXCLUDE_LINE = '.jarvis/'

/** Git settings that cannot make git run anything. Mirrors HARMLESS_GIT_KEY in hooks/guard.mjs (which cannot be imported:
 * it runs on import); keep the two in step. */
export const HARMLESS_GIT_KEY =new RegExp('^(?:' + [
  'core\\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|longpaths|hookspath|fsmonitor|untrackedcache)',
  'extensions\\.(?:worktreeconfig|objectformat)',
  'remote\\..+\\.(?:url|fetch|pushurl)',
  'branch\\..+\\.(?:remote|merge|rebase)',
  'user\\.(?:name|email)',
].join('|') + ')$', 'i')

/** The process environment without any GIT_* variable (GIT_DIR and friends would redirect git), plus `extra`. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v
  return Object.assign(env, { GIT_TERMINAL_PROMPT: '0' }, extra)
}

/** Runs git in `dir` with the user's own config (the project's own repo); returns trimmed stdout, or throws. */
async function git(dir: string, args: string[], timeout = 15000): Promise<string> {
  const { stdout } = await run('git', ['-C', dir, ...SAFE, ...args], { timeout, encoding: 'utf8', env: cleanEnv(), windowsHide: true })
  return stdout.trim()
}

/** True when git exits 0 for these args. */
async function gitOk(dir: string, args: string[]): Promise<boolean> {
  try {
    await git(dir, args)
    return true
  } catch {
    return false
  }
}

/** The checked git folder, <project>/.git/worktrees/<wt> (real path), when the worktree's .git file names it for real
 * (mirrors worktreeLinkOk in the guard); null when not. No git runs. Throws on a filesystem error, which callers treat as no. */
function linkOk(project: string, cwd: string, wt: string): string | null {
  if (!lstatSync(join(project, '.git')).isDirectory()) return null
  const st = lstatSync(join(cwd, '.git'))
  if (!st.isFile() || st.isSymbolicLink()) return null
  const m = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(join(cwd, '.git'), 'utf8'))
  if (!m) return null
  const expected = join(realpathSync.native(project), '.git', 'worktrees', wt)
  const linked = realpathSync.native(resolve(cwd, m[1].trim()))
  // The expected folder must itself be real (no link on the way) and be what the file names.
  const ok = realpathSync.native(expected).toLowerCase() === expected.toLowerCase() && linked.toLowerCase() === expected.toLowerCase()
  return ok ? expected : null
}

/** Git for a folder the lead controls: no system or global config, no GIT_* variables; the check is repeated before every call. Returns the runner, or null when a
 * setting is not a harmless one or the index holds a gitlink (a submodule has its own config). Throws on git errors. */
async function hardenedGit(dir: string, gitDir: string, verify: () => boolean): Promise<GitRunner | null> {
  // A path that does not exist (git skips a missing file) rather than the null device, which git rejects on Windows.
  const noGlobal = join(tmpdir(), 'jarvis-no-git-config-' + randomBytes(8).toString('hex'))
  const env = cleanEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noGlobal })
  const raw = async (args: string[], timeoutMs = 15000): Promise<string> =>
    // The repo is pinned to the folder the link check passed, so the lead's .git file is not read again (no swap after the check).
    (await run('git', ['-C', dir, `--git-dir=${gitDir}`, `--work-tree=${dir}`, ...SAFE, ...args], { timeout: timeoutMs, encoding: 'utf8', env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).stdout
  const check = async (timeoutMs?: number): Promise<boolean> => {
    try {
      if (!verify()) return false
    } catch {
      return false
    }
    for (const line of (await raw(['config', '--list', '--show-scope', '--name-only'], timeoutMs)).split(/\r?\n/)) {
      if (!line) continue
      const tab = line.indexOf('\t')
      if (tab < 0) return false
      if (line.slice(0, tab) === 'command') continue
      if (!HARMLESS_GIT_KEY.test(line.slice(tab + 1))) return false
    }
    return !/^160000 /m.test(await raw(['ls-files', '--stage'], timeoutMs))
  }
  if (!(await check())) return null
  testHooks.afterCheck?.()
  return async (args, timeoutMs) => {
    if (!(await check(timeoutMs))) throw new Error('git settings changed to ones that are not known to be harmless')
    return raw(args, timeoutMs)
  }
}

/** The hardened runner for a main checkout: <folder>/.git must be a real folder, not a link. Null when not, or not safe. */
export async function mainCheckoutGit(folder: string): Promise<GitRunner | null> {
  const gitDir = join(folder, '.git')
  const real = (): boolean => {
    const s = lstatSync(gitDir)
    return s.isDirectory() && !s.isSymbolicLink()
  }
  return real() ? hardenedGit(folder, gitDir, real) : null
}

/** The hardened runner for a lead's cwd: a main checkout (<folder>/.git is a real folder), or a lead worktree
 * (<project>/.claude/worktrees/<wt>, where .git is a file). Null for anything else, or when its settings are not safe. */
export async function checkoutGit(folder: string): Promise<GitRunner | null> {
  try {
    const dir = resolve(folder)
    const st = lstatSync(join(dir, '.git'))
    if (st.isDirectory() && !st.isSymbolicLink()) return await mainCheckoutGit(dir)
    const parent = dirname(dir)
    if (st.isFile() && basename(parent) === 'worktrees' && basename(dirname(parent)) === '.claude') return await worktreeGit(dirname(dirname(parent)), basename(dir))
    return null
  } catch {
    return null
  }
}

/** The hardened git runner for <project>/.claude/worktrees/<wt> (it throws on a git error), or null when the link or the
 * settings are not safe. */
export async function worktreeGit(project: string, wt: string): Promise<GitRunner | null> {
  try {
    const cwd = join(project, '.claude', 'worktrees', wt)
    const gitDir = linkOk(project, cwd, wt)
    return gitDir ? await hardenedGit(cwd, gitDir, () => linkOk(project, cwd, wt) === gitDir) : null
  } catch {
    return null
  }
}

/** The files a worktree lead has changed: committed since it left main (or master), and uncommitted or untracked. Read
 * only, through the same checks as a reuse; null when git cannot be read safely. */
export async function changedFiles(projectFolder: string, wt: string): Promise<string[] | null> {
  try {
    const cwd = join(projectFolder, '.claude', 'worktrees', wt)
    const gitDir = linkOk(projectFolder, cwd, wt)
    const safeGit = gitDir ? await hardenedGit(cwd, gitDir, () => linkOk(projectFolder, cwd, wt) === gitDir) : null
    if (!safeGit) return null
    const main = (await safeGit(['rev-parse', '--verify', '--quiet', 'refs/heads/main']).then(() => true, () => false)) ? 'main' : 'master'
    const committed = await safeGit(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '--ignore-submodules=all', '-z', `refs/heads/${main}...HEAD`])
    const uncommitted = await safeGit(['-c', 'core.autocrlf=input', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'])
    return [...new Set([...committed.split('\0').filter(Boolean), ...parsePorcelain(uncommitted)])]
  } catch {
    return null
  }
}

/** The files a lead in the main checkout has changed: uncommitted and untracked, committed on the checked-out branch
 * since `since` (ms, its task's start; merged branches are not counted), and, off main (or master), committed since it
 * left it. Worktree folders are left out. Read only; null when git cannot be read safely. */
export async function mainChangedFiles(projectFolder: string, since?: number): Promise<string[] | null> {
  try {
    const safeGit = await mainCheckoutGit(projectFolder)
    if (!safeGit) return null
    const uncommitted = await safeGit(['-c', 'core.autocrlf=input', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'])
    const files = parsePorcelain(uncommitted)
    if (since !== undefined) {
      const log = await safeGit(['log', '--no-ext-diff', '--no-textconv', '--first-parent', '--no-merges', '--no-renames', `--since=@${Math.floor(since / 1000)}`, '--name-only', '--pretty=format:', '-z'])
      files.push(...log.split('\0').map((f) => f.replace(/^\n+/, '')))
    }
    const branch = (await safeGit(['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    if (branch !== 'main' && branch !== 'master') {
      // Hardened too: this config sits in the folder the main-checkout lead can write.
      const main = (await safeGit(['rev-parse', '--verify', '--quiet', 'refs/heads/main']).then(() => true, () => false)) ? 'main' : 'master'
      files.push(...(await safeGit(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '--ignore-submodules=all', '-z', `refs/heads/${main}...HEAD`])).split('\0'))
    }
    return [...new Set(files)].filter((f) => f && !f.toLowerCase().startsWith(EXCLUDE_LINE))
  } catch {
    return null
  }
}

export async function ensureWorktree(projectFolder: string, wt: string): Promise<WorktreeResult> {
  try {
    const branch = `jarvis/${wt}`
    const rel = `.claude/worktrees/${wt}`
    const cwd = join(projectFolder, '.claude', 'worktrees', wt)
    const hasBranch = await gitOk(projectFolder, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])

    if (existsSync(cwd)) {
      const unusable = { error: `The folder ${cwd} already exists and is not a usable git worktree of this project.` }
      let gitDir: string | null = null
      try {
        gitDir = linkOk(projectFolder, cwd, wt)
      } catch {
        gitDir = null
      }
      if (!gitDir) return unusable
      let current = ''
      let clean = false
      try {
        const safeGit = await hardenedGit(cwd, gitDir, () => linkOk(projectFolder, cwd, wt) === gitDir)
        if (!safeGit) return { error: `The worktree ${cwd} has git settings that are not known to be harmless; not reusing it.` }
        current = (await safeGit(['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
        // The user's global core.autocrlf is not read here, so a worktree checked out with CRLF would look modified;
        // autocrlf=input compares line endings as LF, so only a real change shows.
        clean = (await safeGit(['-c', 'core.autocrlf=input', 'status', '--porcelain', '--ignore-submodules=all'])).trim() === ''
      } catch {
        return unusable
      }
      if (current !== branch) return { error: `The folder ${cwd} already exists on branch ${current}, not ${branch}.` }
      if (!clean) return { error: `The worktree ${cwd} has uncommitted changes; not reusing it.` }
      await addExclude(projectFolder, rel)
      return { cwd, branch, created: false }
    }
    if (hasBranch) return { error: `The branch ${branch} already exists without a worktree folder; not reusing it.` }

    let main: string | undefined
    for (const b of ['main', 'master']) {
      if (await gitOk(projectFolder, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) {
        main = b
        break
      }
    }
    if (!main) return { error: 'Neither a main nor a master branch exists in this project, so there is nothing to start the worktree from.' }

    const tip = await git(projectFolder, ['rev-parse', `refs/heads/${main}`])
    try {
      await git(projectFolder, ['worktree', 'add', '-b', branch, rel, main], 120000)
    } catch (e) {
      // Undo what this call made: a half-made worktree record, and the branch, but only while it still points at the
      // tip this call started it from (another call may have made a branch of the same name since).
      await gitOk(projectFolder, ['worktree', 'prune'])
      await gitOk(projectFolder, ['update-ref', '-d', `refs/heads/${branch}`, tip])
      throw e
    }
    await addExclude(projectFolder, rel)
    return { cwd, branch, created: true }
  } catch (e) {
    return { error: `Could not set up the worktree: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** Adds .claude/worktrees/ and .jarvis/ (the lead's ticket) to the repo's info/exclude, each unless git already ignores it. */
async function addExclude(projectFolder: string, rel: string): Promise<void> {
  const wanted = [
    { line: EXCLUDE_LINE, probe: rel },
    { line: TICKET_EXCLUDE_LINE, probe: `${TICKET_DIR}/${TICKET_FILE}` }
  ]
  let common: string | undefined
  for (const { line, probe } of wanted) {
    if (await gitOk(projectFolder, ['check-ignore', '-q', probe])) continue
    common ??= resolve(projectFolder, await git(projectFolder, ['rev-parse', '--git-common-dir']))
    const dir = join(common, 'info')
    const file = join(dir, 'exclude')
    mkdirSync(dir, { recursive: true })
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (text.split(/\r?\n/).includes(line)) continue
    appendFileSync(file, (text === '' || text.endsWith('\n') ? '' : '\n') + line + '\n')
  }
}

export type TicketFields = { goal: string; worktree: string; branch: string; minutes: number; tokens: number }

/** The text of a worktree lead's ticket: its task as start_lead or retask gave it. */
export function ticketText(f: TicketFields): string {
  return [
    '# Ticket',
    '',
    'This is your task. Re-read it after compaction instead of asking the Director to resend the brief.',
    '',
    `- Worktree: ${f.worktree}`,
    `- Branch: ${f.branch}`,
    `- Budget: ${f.minutes} minutes and ${f.tokens} tokens`,
    '- Must not: merge or rebase onto main, push',
    '',
    '## Goal',
    '',
    f.goal,
    '',
    'Done when and the checks to run are part of the goal above.',
    ''
  ].join('\n')
}

/** Writes <cwd>/.jarvis/ticket.md. The folder is one the lead controls, so a link in place of the folder or the file is
 * refused or replaced rather than followed. Returns an error text, or null. */
export function writeTicket(cwd: string, f: TicketFields): string | null {
  try {
    const dir = join(cwd, TICKET_DIR)
    if (existsSync(dir)) {
      const st = lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) return `${dir} is not a plain folder; no ticket written.`
    } else mkdirSync(dir)
    const file = join(dir, TICKET_FILE)
    // The folder is the lead's to swap for a junction between the check above and the remove or write: check where it
    // really is, just before each.
    const want = join(realpathSync.native(cwd), TICKET_DIR)
    const inside = (): boolean => realpathSync.native(dir) === want
    if (!inside()) return `${dir} is not inside the worktree; no ticket written.`
    let old: ReturnType<typeof lstatSync> | undefined
    try {
      old = lstatSync(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    if (old) {
      // A link is replaced, never followed; anything but a plain file or a link (a folder) is refused.
      if (old.isSymbolicLink()) unlinkSync(file)
      else if (old.isFile()) rmSync(file)
      else return `${file} is not a plain file; no ticket written.`
    }
    if (!inside()) return `${dir} is not inside the worktree; no ticket written.`
    writeFileSync(file, ticketText(f), { flag: 'wx' })
    return null
  } catch (e) {
    return `Could not write the ticket: ${e instanceof Error ? e.message : String(e)}`
  }
}
