// Merging a worktree lead's branch into main. Each test runs in its own throwaway git repo with a real worktree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureWorktree } from '../src/main/leadWorktree.ts'
import { mergeApproved, prepareMerge, realMergeGit, type MergeDeps, type MergeInput, type Run } from '../src/main/mergeLead.ts'

const IDENT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')]
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...IDENT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** The real runner with an identity, recording every call. */
function recorder(): { deps: MergeDeps; calls: string[][] } {
  const calls: string[][] = []
  return { calls, deps: { git: (dir, args) => { calls.push(args); return realMergeGit(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]) } } }
}

interface Ctx { dir: string; wt: string; wtDir: string; input: MergeInput }

/** A repo on main, with a worktree `alpha` holding one commit (b.txt). `tracked` puts docs/progress.md in main. */
function inRepo(name: string, opts: { tracked?: boolean }, body: (c: Ctx) => void | Promise<void>) {
  test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-merge-'))
    try {
      git(dir, 'init', '-b', 'main')
      // The code under test commits the merge itself, so the repo needs its own identity: a clean PC may have none.
      git(dir, 'config', 'user.name', 'Test')
      git(dir, 'config', 'user.email', 'test@example.com')
      writeFileSync(join(dir, 'a.txt'), 'one\n')
      git(dir, 'add', 'a.txt')
      if (opts.tracked) {
        mkdirSync(join(dir, 'docs'))
        writeFileSync(join(dir, 'docs', 'progress.md'), 'base\n')
        git(dir, 'add', 'docs/progress.md')
      }
      git(dir, 'commit', '-m', 'first')
      const r = await ensureWorktree(dir, 'alpha')
      assert.ok(!('error' in r), JSON.stringify(r))
      const wtDir = join(dir, '.claude', 'worktrees', 'alpha')
      writeFileSync(join(wtDir, 'b.txt'), 'bee\n')
      git(wtDir, 'add', 'b.txt')
      git(wtDir, 'commit', '-m', 'add b')
      await body({ dir, wt: 'alpha', wtDir, input: { folder: dir, wt: 'alpha', goal: 'Add b.txt\nsecond line', leadBusy: false, checksLine: 'tests passed', mainBusyLead: null } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

const snap = (dir: string) => [git(dir, 'rev-parse', 'HEAD'), git(dir, 'for-each-ref'), git(dir, 'status', '--porcelain')].join('\n--\n')

async function refusedAndUnchanged(c: Ctx, input: MergeInput, match: RegExp, deps?: MergeDeps) {
  const before = snap(c.dir)
  const r = await prepareMerge(input, deps)
  assert.ok('refused' in r, JSON.stringify(r))
  if ('refused' in r) assert.match(r.refused, match)
  assert.equal(snap(c.dir), before)
}

inRepo('prepare gives the facts for a clean branch', {}, async (c) => {
  const r = await prepareMerge(c.input)
  assert.ok('facts' in r, JSON.stringify(r))
  if (!('facts' in r)) return
  assert.equal(r.facts.branch, 'jarvis/alpha')
  assert.equal(r.facts.main, 'main')
  assert.equal(r.facts.mainSha, git(c.dir, 'rev-parse', 'main'))
  assert.equal(r.facts.branchSha, git(c.dir, 'rev-parse', 'jarvis/alpha'))
  assert.equal(r.facts.commits.length, 1)
  assert.match(r.facts.diffstat, /b\.txt/)
  assert.equal(r.facts.progressTracked, false)
})

inRepo('refuses: lead busy', {}, (c) => refusedAndUnchanged(c, { ...c.input, leadBusy: true }, /still working/))
inRepo('refuses: only the lead\'s helpers or background commands still run', {}, (c) =>
  refusedAndUnchanged(c, { ...c.input, leadBusy: true, onlyBackground: true }, /helpers or background commands still running; wait until they finish/))
inRepo('refuses: checks not passed',{}, async (c) => {
  await refusedAndUnchanged(c, { ...c.input, checksLine: 'lint passed, tests failed' }, /checks/)
  await refusedAndUnchanged(c, { ...c.input, checksLine: null }, /checks/)
})
inRepo('refuses: a non-harmless local config key', {}, async (c) => {
  git(c.dir, 'config', 'merge.evil.driver', 'echo hi')
  await refusedAndUnchanged(c, c.input, /not known to be harmless/)
})
inRepo('refuses: main checkout on another branch', {}, async (c) => {
  git(c.dir, 'branch', 'other')
  git(c.dir, 'checkout', 'other')
  await refusedAndUnchanged(c, c.input, /not main/)
})
inRepo('refuses: main checkout has uncommitted changes, but not .jarvis/', {}, async (c) => {
  mkdirSync(join(c.dir, '.jarvis'))
  writeFileSync(join(c.dir, '.jarvis', 'ticket.md'), 'x')
  assert.ok('facts' in (await prepareMerge(c.input)))
  writeFileSync(join(c.dir, 'a.txt'), 'changed\n')
  await refusedAndUnchanged(c, c.input, /uncommitted changes \(a\.txt\)/)
})
inRepo('refuses: a lead is working in the main checkout', {}, (c) => refusedAndUnchanged(c, { ...c.input, mainBusyLead: 'beta' }, /beta/))
inRepo('refuses: worktree not readable safely', {}, (c) => refusedAndUnchanged(c, c.input, /cannot be read safely/, { worktreeGit: async () => null }))
inRepo('refuses: worktree has uncommitted work, ignoring .jarvis/ and docs/progress.md', {}, async (c) => {
  mkdirSync(join(c.wtDir, 'docs'), { recursive: true })
  writeFileSync(join(c.wtDir, 'docs', 'progress.md'), 'notes')
  assert.ok('facts' in (await prepareMerge(c.input)))
  writeFileSync(join(c.wtDir, 'c.txt'), 'loose')
  await refusedAndUnchanged(c, c.input, /uncommitted changes \(c\.txt\)/)
})
inRepo('refuses: nothing to merge', {}, async (c) => {
  git(c.dir, 'merge', '--ff-only', 'jarvis/alpha')
  await refusedAndUnchanged(c, c.input, /nothing to merge/)
})
inRepo('refuses a conflict with the file list and writes nothing', {}, async (c) => {
  writeFileSync(join(c.wtDir, 'a.txt'), 'branch\n')
  git(c.wtDir, 'commit', '-am', 'branch a')
  writeFileSync(join(c.dir, 'a.txt'), 'main\n')
  git(c.dir, 'commit', '-am', 'main a')
  await refusedAndUnchanged(c, c.input, /a\.txt.*rebase jarvis\/alpha onto main, rerun checks/)
})

inRepo('merges, keeps the worktree and branch on keep', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  const r = await mergeApproved(c.input, p.facts, 'keep')
  assert.ok('merged' in r, JSON.stringify(r))
  if (!('merged' in r)) return
  assert.equal(r.removed, false)
  assert.equal(r.sha, git(c.dir, 'rev-parse', 'HEAD'))
  assert.equal(git(c.dir, 'log', '-1', '--format=%s'), 'Merge alpha: Add b.txt')
  assert.equal(git(c.dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3)
  assert.ok(existsSync(join(c.dir, 'b.txt')))
  assert.ok(existsSync(c.wtDir))
  assert.match(git(c.dir, 'branch', '--list', 'jarvis/alpha'), /jarvis\/alpha/)
})

inRepo('merges and removes the worktree and branch on remove, with no force flags', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  const { deps, calls } = recorder()
  const r = await mergeApproved(c.input, p.facts, 'remove', deps)
  assert.ok('merged' in r && r.removed, JSON.stringify(r))
  assert.ok(!existsSync(c.wtDir))
  assert.equal(git(c.dir, 'branch', '--list', 'jarvis/alpha'), '')
  const rm = calls.filter((a) => a[0] === 'worktree' || a[0] === 'branch')
  assert.equal(rm.length, 2)
  for (const a of calls) for (const x of a) assert.ok(!/^(--force|-f|-D|-fd|--delete)$/.test(x), `forbidden flag in ${a.join(' ')}`)
  const merge = calls.find((a) => a[0] === 'merge' && a[1] === '--no-ff')
  assert.ok(merge, 'no merge call')
  assert.ok(merge.includes('--no-commit'), merge.join(' '))
  assert.equal(merge[merge.length - 1], p.facts.branchSha, 'the merge must be given the approved sha')
  assert.ok(!merge.some((x) => x.startsWith('refs/heads/jarvis/')), 'the merge must not be given the ref')
})

inRepo('a git refusal to remove is reported and nothing more runs', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  git(c.dir, 'worktree', 'lock', c.wtDir)
  const { deps, calls } = recorder()
  const r = await mergeApproved(c.input, p.facts, 'remove', deps)
  assert.ok('merged' in r, JSON.stringify(r))
  if (!('merged' in r)) return
  assert.equal(r.removed, false)
  assert.ok(r.removeError)
  assert.ok(existsSync(c.wtDir))
  assert.match(git(c.dir, 'branch', '--list', 'jarvis/alpha'), /jarvis\/alpha/)
  assert.ok(!calls.some((a) => a[0] === 'branch'))
})

inRepo('a commit added after prepare refuses and changes nothing', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  writeFileSync(join(c.wtDir, 'late.txt'), 'late\n')
  git(c.wtDir, 'add', 'late.txt')
  git(c.wtDir, 'commit', '-m', 'late')
  const before = snap(c.dir)
  const r = await mergeApproved(c.input, p.facts, 'remove')
  assert.ok('refused' in r, JSON.stringify(r))
  if ('refused' in r) assert.match(r.refused, /moved/)
  assert.equal(snap(c.dir), before)
})

inRepo('a conflict only in a tracked docs/progress.md merges and keeps the main copy', { tracked: true }, async (c) => {
  writeFileSync(join(c.wtDir, 'docs', 'progress.md'), 'branch notes\n')
  git(c.wtDir, 'commit', '-am', 'branch progress')
  writeFileSync(join(c.dir, 'docs', 'progress.md'), 'main notes\n')
  git(c.dir, 'commit', '-am', 'main progress')
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p, JSON.stringify(p))
  if (!('facts' in p)) return
  assert.equal(p.facts.progressTracked, true)
  const r = await mergeApproved(c.input, p.facts, 'keep')
  assert.ok('merged' in r, JSON.stringify(r))
  assert.equal(readFileSync(join(c.dir, 'docs', 'progress.md'), 'utf8').replace(/\r/g, ''), 'main notes\n')
  assert.ok(existsSync(join(c.dir, 'b.txt')))
  assert.equal(git(c.dir, 'status', '--porcelain'), '')
  assert.equal(git(c.dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3)
})

inRepo('beforeRemove runs after the merge and before the worktree is removed, and not on a refusal', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  // Refused at the re-check (the branch moved): the lead must not be touched.
  writeFileSync(join(c.wtDir, 'late.txt'), 'late\n')
  git(c.wtDir, 'add', 'late.txt')
  git(c.wtDir, 'commit', '-m', 'late')
  let ran = 0
  const refused = await mergeApproved(c.input, p.facts, 'remove', { beforeRemove: async () => void ran++ })
  assert.ok('refused' in refused, JSON.stringify(refused))
  assert.equal(ran, 0)
  assert.ok(existsSync(c.wtDir))
  const p2 = await prepareMerge(c.input)
  assert.ok('facts' in p2)
  if (!('facts' in p2)) return
  const seen: boolean[] = []
  const r = await mergeApproved(c.input, p2.facts, 'remove', { beforeRemove: async () => void seen.push(existsSync(c.wtDir) && existsSync(join(c.dir, 'b.txt'))) })
  assert.ok('merged' in r && r.removed, JSON.stringify(r))
  assert.deepEqual(seen, [true])
  assert.ok(!existsSync(c.wtDir))
})

inRepo('a worktree whose git settings are no longer safe once the lead has stopped is merged but not removed', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  let calls = 0
  // Safe for the re-check before the merge, unsafe by the time the lead has stopped.
  const worktreeGit = async () => (++calls === 1 ? async () => '' : null)
  const r = await mergeApproved(c.input, p.facts, 'remove', { worktreeGit, beforeRemove: async () => undefined })
  assert.ok('merged' in r, JSON.stringify(r))
  if (!('merged' in r)) return
  assert.equal(r.removed, false)
  assert.match(r.removeError ?? '', /not known to be harmless/)
  assert.ok(existsSync(c.wtDir))
  assert.equal(calls, 2)
})

inRepo('beforeRemove does not run on keep', {}, async (c) => {
  const p = await prepareMerge(c.input)
  assert.ok('facts' in p)
  if (!('facts' in p)) return
  let ran = 0
  const r = await mergeApproved(c.input, p.facts, 'keep', { beforeRemove: async () => void ran++ })
  assert.ok('merged' in r, JSON.stringify(r))
  assert.equal(ran, 0)
})

inRepo('progressDirty is recorded when docs/progress.md has changes in the worktree', {}, async (c) => {
  const clean = await prepareMerge(c.input)
  assert.ok('facts' in clean && !clean.facts.progressDirty, JSON.stringify(clean))
  mkdirSync(join(c.wtDir, 'docs'), { recursive: true })
  writeFileSync(join(c.wtDir, 'docs', 'progress.md'), 'notes')
  const dirty = await prepareMerge(c.input)
  assert.ok('facts' in dirty && dirty.facts.progressDirty, JSON.stringify(dirty))
})

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)

/** A fake git that answers the checks as a clean repo; `over` answers first (return undefined to fall through). */
function fakeGit(calls: string[][], over: (args: string[]) => Run | Promise<Run> | undefined = () => undefined): MergeDeps {
  const ok = (out = ''): Run => ({ ok: true, out, err: '', code: 0 })
  return {
    worktreeGit: async () => async () => '',
    git: async (_dir, args) => {
      calls.push(args)
      const o = await over(args)
      if (o) return o
      const a = args.join(' ')
      if (a.startsWith('symbolic-ref')) return ok('main\n')
      if (a === 'rev-list --count refs/heads/main..refs/heads/jarvis/alpha') return ok('1\n')
      if (a === 'rev-parse --verify refs/heads/main') return ok(A)
      if (a === 'rev-parse --verify refs/heads/jarvis/alpha') return ok(B)
      if (a === 'rev-parse --verify HEAD') return ok(A)
      if (a === 'rev-parse HEAD') return ok(C)
      return ok()
    }
  }
}
const fakeInput: MergeInput = { folder: join(tmpdir(), 'jarvis-fake-merge'), wt: 'alpha', goal: 'g', leadBusy: false, checksLine: 'tests passed', mainBusyLead: null }

test('merge-tree exiting 2 refuses with git\'s words and merges nothing', async () => {
  const calls: string[][] = []
  const r = await prepareMerge(fakeInput, fakeGit(calls, (a) => (a[0] === 'merge-tree' ? { ok: false, out: '', err: 'fatal: boom', code: 2 } : undefined)))
  assert.ok('refused' in r, JSON.stringify(r))
  if ('refused' in r) assert.match(r.refused, /could not test the merge.*boom/)
  assert.ok(!calls.some((a) => a[0] === 'merge'))
})

test('a surprise conflict outside docs/progress.md aborts the merge and refuses', async () => {
  const calls: string[][] = []
  const deps = fakeGit(calls, (a) => {
    if (a[0] === 'merge' && a[1] === '--no-ff') return { ok: false, out: 'CONFLICT', err: '', code: 1 }
    if (a[0] === 'diff' && a[1] === '--name-only') return { ok: true, out: 'a.txt\ndocs/progress.md\n', err: '', code: 0 }
    return undefined
  })
  const p = await prepareMerge(fakeInput, deps)
  assert.ok('facts' in p, JSON.stringify(p))
  if (!('facts' in p)) return
  const r = await mergeApproved(fakeInput, { ...p.facts, progressTracked: true }, 'keep', deps)
  assert.ok('refused' in r, JSON.stringify(r))
  if ('refused' in r) assert.match(r.refused, /conflicts in a\.txt/)
  assert.ok(calls.some((a) => a[0] === 'merge' && a[1] === '--abort'))
  assert.ok(!calls.some((a) => a[0] === 'commit'))
})

test('a MERGE_HEAD that is not the approved branch tip aborts before the commit', async () => {
  const calls: string[][] = []
  const deps = fakeGit(calls, (a) => (a[0] === 'rev-parse' && a[2] === 'MERGE_HEAD' ? { ok: true, out: C, err: '', code: 0 } : undefined))
  const p = await prepareMerge(fakeInput, deps)
  assert.ok('facts' in p, JSON.stringify(p))
  if (!('facts' in p)) return
  const r = await mergeApproved(fakeInput, { ...p.facts, progressTracked: true }, 'keep', deps)
  assert.ok('refused' in r, JSON.stringify(r))
  assert.ok(calls.some((a) => a[0] === 'merge' && a[1] === '--abort'))
  assert.ok(!calls.some((a) => a[0] === 'commit'))
})

for (const tracked of [false, true]) {
  const where = tracked ? 'tracked' : 'untracked'
  const movedCase = async (mergeHead: string, headNow: string) => {
    const calls: string[][] = []
    const res = (out: string): Run => ({ ok: true, out, err: '', code: 0 })
    const deps = fakeGit(calls, (a) => {
      if (a[0] === 'ls-files' && a[1] === '--error-unmatch') return tracked ? undefined : { ok: false, out: '', err: 'no', code: 1 }
      if (a[0] === 'rev-parse' && a[2] === 'MERGE_HEAD') return res(mergeHead)
      if (a[0] === 'rev-parse' && a[1] === '--verify' && a[2] === 'HEAD') return res(headNow)
      return undefined
    })
    const p = await prepareMerge(fakeInput, deps)
    assert.ok('facts' in p, JSON.stringify(p))
    if (!('facts' in p)) return
    assert.equal(p.facts.progressTracked, tracked)
    const r = await mergeApproved(fakeInput, p.facts, 'keep', deps)
    assert.ok('refused' in r, JSON.stringify(r))
    assert.ok(calls.some((a) => a[0] === 'merge' && a[1] === '--abort'))
    assert.ok(!calls.some((a) => a[0] === 'commit'))
  }
  // The merge ends up holding commit C, not the approved B.
  test(`a branch that moved after the tip check is refused, aborted and not committed (${where} progress)`, () => movedCase(C, A))
  test(`a main that moved under the merge is refused, aborted and not committed (${where} progress)`, () => movedCase(B, C))
}

test('two approved merges on one folder run one after the other', async () => {
  const log: string[] = []
  const tag = (name: string): MergeDeps => ({
    worktreeGit: async () => async () => '',
    git: async (_dir, args) => {
      log.push(`${name}:start`)
      await new Promise((r) => setTimeout(r, 15))
      log.push(`${name}:end`)
      // The index read fails, so each call refuses after two git calls.
      return args[0] === 'ls-files' ? { ok: false, out: '', err: 'no', code: 1 } : { ok: true, out: '', err: '', code: 0 }
    }
  })
  const facts = { folder: fakeInput.folder, wt: 'alpha', branch: 'jarvis/alpha', main: 'main', mainSha: A, branchSha: B, commits: [], diffstat: '', progressTracked: false, progressDirty: false, goal: 'g' }
  const same = join(fakeInput.folder, '..', 'jarvis-fake-merge')
  const [x, y] = await Promise.all([mergeApproved(fakeInput, facts, 'keep', tag('A')), mergeApproved({ ...fakeInput, folder: same }, facts, 'keep', tag('B'))])
  assert.ok('refused' in x && 'refused' in y)
  assert.deepEqual(log, ['A:start', 'A:end', 'A:start', 'A:end', 'B:start', 'B:end', 'B:start', 'B:end'])
})

inRepo('a tracked docs/progress.md with a conflict elsewhere still refuses', { tracked: true }, async (c) => {
  writeFileSync(join(c.wtDir, 'a.txt'), 'branch\n')
  writeFileSync(join(c.wtDir, 'docs', 'progress.md'), 'branch notes\n')
  git(c.wtDir, 'commit', '-am', 'branch')
  writeFileSync(join(c.dir, 'a.txt'), 'main\n')
  writeFileSync(join(c.dir, 'docs', 'progress.md'), 'main notes\n')
  git(c.dir, 'commit', '-am', 'main')
  await refusedAndUnchanged(c, c.input, /a\.txt/)
})
