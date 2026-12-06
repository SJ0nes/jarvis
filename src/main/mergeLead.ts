// Merging a worktree lead's branch jarvis/<wt> into main, only after the user approved. prepareMerge checks and changes
// nothing; mergeApproved re-checks everything, then merges in the main checkout (hooks off, never forced), and removes the
// worktree and branch only on request, with plain git (no --force, no -D). A refusal is a plain reason and leaves things as they were.
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { SAFE, cleanEnv, HARMLESS_GIT_KEY, worktreeGit } from './leadWorktree.ts'
import { parsePorcelain } from './gitState.ts'
import { checksPassed } from './reportForm.ts'
import type { Run } from './push.ts'

export type { Run }
export type MergeGit = (dir: string, args: string[]) => Promise<Run>

export interface MergeDeps {
  git?: MergeGit
  /** The hardened runner for the lead's worktree (throws on a git error), or null when it cannot be read safely. */
  worktreeGit?: (project: string, wt: string) => Promise<((args: string[]) => Promise<string>) | null>
  /** mergeApproved only: runs after a successful merge, right before `git worktree remove` (the lead is stopped here). */
  beforeRemove?: () => Promise<void>
}

export interface MergeInput {
  folder: string
  wt: string
  goal: string
  leadBusy: boolean
  /** With leadBusy: the lead itself is at its prompt, and only its helpers or background commands still run. */
  onlyBackground?: boolean
  checksLine: string | null
  /** A lead running in the main checkout (not a worktree), by name; null when none. */
  mainBusyLead: string | null
}

export interface MergeFacts {
  folder: string
  wt: string
  branch: string
  main: string
  mainSha: string
  branchSha: string
  commits: string[]
  diffstat: string
  progressTracked: boolean
  /** docs/progress.md is untracked or changed in the worktree, so git will refuse to remove the worktree. */
  progressDirty: boolean
  goal: string
}

export type MergeDone = { merged: true; sha: string; removed: boolean; removeError?: string }

/** git for real: execFile, no shell, the user's own system and global config (identity, autocrlf), no GIT_* variables; never throws. */
export function realMergeGit(dir: string, args: string[], timeoutMs = 120_000): Promise<Run> {
  return new Promise((done) => {
    execFile('git', ['-C', dir, ...SAFE, ...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: cleanEnv(), encoding: 'utf8' }, (err, out, errOut) => {
      done({ ok: !err, out: String(out ?? ''), err: String(errOut ?? '') || (err ? String(err.message) : ''), code: err ? (err as { code?: number | string }).code ?? null : 0 })
    })
  })
}

const PROGRESS = 'docs/progress.md'
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 300)
const refuse = (why: string): { refused: string } => ({ refused: why })
const lines = (s: string): string[] => s.split(/\r?\n/).filter((l) => l.trim() !== '')

/** The message of the merge commit. */
function mergeMessage(wt: string, goal: string): string {
  const first = goal.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''
  return first ? `Merge ${wt}: ${first.slice(0, 72)}` : `Merge ${wt}`
}

export async function prepareMerge(input: MergeInput, deps: MergeDeps = {}): Promise<{ refused: string } | { facts: MergeFacts }> {
  const git = deps.git ?? realMergeGit
  const wtGitOf = deps.worktreeGit ?? worktreeGit
  const { folder, wt } = input
  const g = (args: string[]): Promise<Run> => git(folder, args)
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(wt) || wt.includes('..')) return refuse(`the worktree name "${wt.slice(0, 40)}" is not allowed`)
    const branch = `jarvis/${wt}`
    if (input.leadBusy) return refuse(input.onlyBackground ? `the lead on ${wt} has helpers or background commands still running; wait until they finish` : `the lead on ${wt} is still working; wait until it has stopped`)
    const checks = checksPassed(input.checksLine)
    if (!checks.ok) return refuse(`the checks are not shown to have passed: ${checks.why}`)

    // A lead could plant a merge driver or filter in the shared .git/config.
    const cfg = await g(['config', '--list', '--show-scope', '--name-only'])
    if (!cfg.ok) return refuse(`the project's git settings could not be read (${oneLine(cfg.err)})`)
    for (const line of lines(cfg.out)) {
      const tab = line.indexOf('\t')
      if (tab < 0) return refuse('the project has a git setting that could not be read')
      const scope = line.slice(0, tab)
      const key = line.slice(tab + 1)
      if ((scope === 'local' || scope === 'worktree') && !HARMLESS_GIT_KEY.test(key)) return refuse(`the project's git config has a setting not known to be harmless (${key.slice(0, 80)})`)
    }
    const staged = await g(['ls-files', '--stage'])
    if (!staged.ok) return refuse(`the project's index could not be read (${oneLine(staged.err)})`)
    if (/^160000 /m.test(staged.out)) return refuse('the project holds a submodule (gitlink); not merging into it')

    const hasMain = (await g(['rev-parse', '--verify', '--quiet', 'refs/heads/main'])).ok
    const main = hasMain ? 'main' : 'master'
    const head = await g(['symbolic-ref', '--short', 'HEAD'])
    if (!head.ok) return refuse('the main checkout is not on a branch (detached HEAD)')
    if (head.out.trim() !== main) return refuse(`the main checkout is on ${head.out.trim().slice(0, 60)}, not ${main}`)
    const status = await g(['-c', 'core.autocrlf=input', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'])
    if (!status.ok) return refuse(`the main checkout could not be read (${oneLine(status.err)})`)
    const dirty = parsePorcelain(status.out).filter((p) => !p.startsWith('.jarvis/'))
    if (dirty.length) return refuse(`the main checkout has uncommitted changes (${dirty.slice(0, 5).join(', ')}); commit or stash them first`)
    if (input.mainBusyLead) return refuse(`the lead ${input.mainBusyLead} is working in the main checkout; wait until it has stopped`)

    const wtGit = await wtGitOf(folder, wt)
    if (!wtGit) return refuse(`the worktree ${wt} cannot be read safely`)
    const wtStatus = await wtGit(['-c', 'core.autocrlf=input', 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=all'])
    const wtChanged = parsePorcelain(wtStatus)
    const progressDirty = wtChanged.includes(PROGRESS)
    const wtDirty = wtChanged.filter((p) => !p.startsWith('.jarvis/') && p !== PROGRESS)
    if (wtDirty.length) return refuse(`the worktree ${wt} has uncommitted changes (${wtDirty.slice(0, 5).join(', ')}); the lead must commit or drop them`)

    const mainRef = `refs/heads/${main}`
    const branchRef = `refs/heads/${branch}`
    const counted = await g(['rev-list', '--count', `${mainRef}..${branchRef}`])
    const n = Number(counted.out.trim())
    if (!counted.ok || !Number.isInteger(n)) return refuse(`the commits on ${branch} could not be counted (${oneLine(counted.err)})`)
    if (n === 0) return refuse(`nothing to merge: ${branch} has no commits beyond ${main}`)

    const progressTracked = (await g(['ls-files', '--error-unmatch', '--', PROGRESS])).ok
    const tree = await g(['merge-tree', '--write-tree', '--name-only', '--no-messages', mainRef, branchRef])
    if (!tree.ok) {
      if (tree.code === 1) {
        const files = [...new Set(lines(tree.out).slice(1).map((l) => l.trim()))]
        const others = progressTracked ? files.filter((f) => f !== PROGRESS) : files
        if (others.length || !files.length) return refuse(`merging ${branch} into ${main} would conflict in ${files.slice(0, 10).join(', ') || 'files git did not name'}; rebase ${branch} onto ${main}, rerun checks`)
      } else return refuse(`git could not test the merge (${oneLine(tree.err || tree.out)})`)
    }

    const sha = async (ref: string): Promise<string> => (await g(['rev-parse', '--verify', ref])).out.trim()
    const mainSha = await sha(mainRef)
    const branchSha = await sha(branchRef)
    if (!/^[0-9a-f]{40,64}$/.test(mainSha) || !/^[0-9a-f]{40,64}$/.test(branchSha)) return refuse('git could not read the branch tips')
    const log = await g(['log', '--oneline', '-n', '30', `${mainRef}..${branchRef}`])
    const stat = await g(['diff', '--stat', `${mainRef}...${branchRef}`])
    return { facts: { folder, wt, branch, main, mainSha, branchSha, commits: lines(log.out).slice(0, 30), diffstat: stat.out.trim(), progressTracked, progressDirty, goal: input.goal } }
  } catch (e) {
    return refuse(`the checks could not run (${oneLine(e instanceof Error ? e.message : String(e))})`)
  }
}

// One approved merge at a time per project folder: two would interleave their merge, commit and remove steps.
const folderQueue = new Map<string, Promise<unknown>>()

export function mergeApproved(input: MergeInput, facts: MergeFacts, choice: 'remove' | 'keep', deps: MergeDeps = {}): Promise<MergeDone | { refused: string }> {
  const key = resolve(input.folder)
  const prev = folderQueue.get(key) ?? Promise.resolve()
  const run = prev.then(() => mergeApprovedNow(input, facts, choice, deps))
  const tail = run.catch(() => undefined)
  folderQueue.set(key, tail)
  void tail.then(() => {
    if (folderQueue.get(key) === tail) folderQueue.delete(key)
  })
  return run
}

async function mergeApprovedNow(input: MergeInput, facts: MergeFacts, choice: 'remove' | 'keep', deps: MergeDeps): Promise<MergeDone | { refused: string }> {
  const git = deps.git ?? realMergeGit
  const g = (args: string[]): Promise<Run> => git(input.folder, args)
  const again = await prepareMerge(input, deps)
  if ('refused' in again) return again
  const now = again.facts
  if (now.mainSha !== facts.mainSha || now.branchSha !== facts.branchSha) return refuse(`${facts.main} or ${facts.branch} has moved since it was approved; ask again`)
  const msg = mergeMessage(now.wt, input.goal)
  const abort = async (): Promise<void> => {
    await g(['merge', '--abort'])
  }
  // Merge the approved commit itself, never the branch name: a helper may commit to the branch after the check above.
  const m = await g(['merge', '--no-ff', '--no-commit', now.branchSha])
  if (now.progressTracked) {
    if (!m.ok) {
      // A stop on a conflict in docs/progress.md alone is expected: main's copy is kept below.
      const unmerged = lines((await g(['diff', '--name-only', '--diff-filter=U'])).out)
      const other = unmerged.filter((f) => f !== PROGRESS)
      if (!unmerged.length || other.length) {
        await abort()
        return refuse(other.length ? `the merge stopped on conflicts in ${other.slice(0, 10).join(', ')}; nothing merged` : `the merge failed (${oneLine(m.err || m.out)}); nothing merged`)
      }
    }
  } else if (!m.ok) {
    await abort()
    return refuse(`the merge failed (${oneLine(m.err || m.out)}); nothing merged`)
  }
  const mh = await g(['rev-parse', '--verify', 'MERGE_HEAD'])
  const hd = await g(['rev-parse', '--verify', 'HEAD'])
  if (!mh.ok || mh.out.trim() !== now.branchSha || !hd.ok || hd.out.trim() !== now.mainSha) {
    await abort()
    return refuse(`${facts.main} or ${facts.branch} has moved since it was approved; ask again`)
  }
  if (now.progressTracked) {
    const co = await g(['checkout', 'HEAD', '--', PROGRESS])
    if (!co.ok) {
      await abort()
      return refuse(`the merge could not be finished (${oneLine(co.err || co.out)}); nothing merged`)
    }
  }
  const done = await g(['commit', '--no-edit', '-m', msg])
  if (!done.ok) {
    await abort()
    return refuse(`the merge could not be finished (${oneLine(done.err || done.out)}); nothing merged`)
  }
  const sha = (await g(['rev-parse', 'HEAD'])).out.trim()
  if (choice !== 'remove') return { merged: true, sha, removed: false }
  if (deps.beforeRemove) await deps.beforeRemove()
  // The lead could change the worktree's git settings until it stopped; git runs a setting like that during the remove.
  const wtGitNow = await (deps.worktreeGit ?? worktreeGit)(input.folder, now.wt)
  if (!wtGitNow) return { merged: true, sha, removed: false, removeError: `the worktree's git settings are not known to be harmless, so it was left in place` }
  const path = join(input.folder, '.claude', 'worktrees', now.wt)
  const rm = await g(['worktree', 'remove', path])
  if (!rm.ok) return { merged: true, sha, removed: false, removeError: `git would not remove the worktree (${oneLine(rm.err || rm.out)}); it and the branch are left in place` }
  const br = await g(['branch', '-d', now.branch])
  if (!br.ok) return { merged: true, sha, removed: false, removeError: `the worktree was removed but git would not delete ${now.branch} (${oneLine(br.err || br.out)})` }
  return { merged: true, sha, removed: true }
}
