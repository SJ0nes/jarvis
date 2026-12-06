// Creating or reusing a lead's git worktree. Each test runs in its own throwaway git repo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changedFiles, ensureWorktree, mainChangedFiles, testHooks, worktreeGit } from '../src/main/leadWorktree.ts'

const IDENT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')]
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...IDENT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** Makes a repo on main with one commit, runs the body, then removes it. */
function inRepo(name: string, body: (dir: string) => void | Promise<void>) {
  test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-wt-'))
    try {
      git(dir, 'init', '-b', 'main')
      writeFileSync(join(dir, 'a.txt'), 'one\n')
      git(dir, 'add', 'a.txt')
      git(dir, 'commit', '-m', 'first')
      await body(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
const exclude = (dir: string) => {
  const f = join(dir, '.git', 'info', 'exclude')
  return existsSync(f) ? readFileSync(f, 'utf8') : ''
}
const fwd = (p: string) => p.replace(/\\/g, '/')

inRepo('creates the worktree and branch from the tip of main', async (dir) => {
  const r = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in r), JSON.stringify(r))
  if ('error' in r) return
  assert.equal(r.created, true)
  assert.equal(r.branch, 'jarvis/alpha')
  assert.equal(r.cwd, join(dir, '.claude', 'worktrees', 'alpha'))
  assert.equal(git(r.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'jarvis/alpha')
  assert.equal(git(r.cwd, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'main'))
})

inRepo('falls back to master when there is no main', async (dir) => {
  git(dir, 'branch', '-m', 'main', 'master')
  const r = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in r), JSON.stringify(r))
})

inRepo('errors when neither main nor master exists', async (dir) => {
  git(dir, 'branch', '-m', 'main', 'trunk')
  const r = await ensureWorktree(dir, 'alpha')
  assert.ok('error' in r)
  if ('error' in r) assert.match(r.error, /main/)
})

inRepo('adds the worktrees folder to the exclude file when it is not ignored', async (dir) => {
  await ensureWorktree(dir, 'alpha')
  assert.equal(exclude(dir).split(/\r?\n/).filter((l) => l === '.claude/worktrees/').length, 1)
  await ensureWorktree(dir, 'beta')
  assert.equal(exclude(dir).split(/\r?\n/).filter((l) => l === '.claude/worktrees/').length, 1)
})

inRepo('leaves the exclude file alone when .gitignore already ignores the folder', async (dir) => {
  writeFileSync(join(dir, '.gitignore'), '.claude/worktrees/\n')
  git(dir, 'add', '.gitignore')
  git(dir, 'commit', '-m', 'ignore')
  const r = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.ok(!exclude(dir).includes('.claude/worktrees/'))
})

inRepo('reuses an existing clean worktree on its branch', async (dir) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first))
  const again = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in again), JSON.stringify(again))
  if ('error' in again || 'error' in first) return
  assert.equal(again.created, false)
  assert.equal(again.cwd, first.cwd)
  assert.equal(again.branch, 'jarvis/alpha')
})

inRepo('refuses a dirty worktree', async (dir) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first))
  if ('error' in first) return
  writeFileSync(join(first.cwd, 'new.txt'), 'x')
  const again = await ensureWorktree(dir, 'alpha')
  assert.ok('error' in again)
})

inRepo('refuses a worktree that is on another branch', async (dir) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first))
  if ('error' in first) return
  git(first.cwd, 'switch', '-c', 'other')
  const again = await ensureWorktree(dir, 'alpha')
  assert.ok('error' in again)
})

inRepo('refuses an existing branch that has no folder', async (dir) => {
  git(dir, 'branch', 'jarvis/alpha')
  const r = await ensureWorktree(dir, 'alpha')
  assert.ok('error' in r)
  assert.ok(!existsSync(join(dir, '.claude', 'worktrees', 'alpha')))
})

inRepo('a failed add reports the error and leaves no branch behind', async (dir) => {
  writeFileSync(join(dir, '.claude'), 'a file where the folder should be')
  const r = await ensureWorktree(dir, 'alpha')
  assert.ok('error' in r, JSON.stringify(r))
  assert.equal(git(dir, 'branch', '--list', 'jarvis/alpha'), '')
})

inRepo('refuses a reused folder whose .git file points at another repository, and never runs its filter', async (dir) => {
  const other = mkdtempSync(join(tmpdir(), 'jarvis-wt-evil-'))
  try {
    git(other, 'init', '-b', 'main')
    writeFileSync(join(other, 'a.txt'), 'one\n')
    git(other, 'add', 'a.txt')
    git(other, 'commit', '-m', 'first')
    const marker = join(other, 'marker.txt')
    git(other, 'config', 'filter.x.clean', `echo ran > "${fwd(marker)}"; cat`)
    writeFileSync(join(other, '.git', 'info', 'attributes'), '* filter=x\n')
    const wt = join(dir, '.claude', 'worktrees', 'alpha')
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, '.git'), `gitdir: ${fwd(join(other, '.git'))}\n`)
    // Same size as the indexed file but a different mtime, so git must run the clean filter to learn whether it changed.
    writeFileSync(join(wt, 'a.txt'), 'one\n')
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(wt, 'a.txt'), later, later)
    const r = await ensureWorktree(dir, 'alpha')
    assert.ok('error' in r, JSON.stringify(r))
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(other, { recursive: true, force: true })
  }
})

inRepo('refuses a reused worktree whose worktree config sets a setting that is not harmless', async (dir) => {
  git(dir, 'config', 'extensions.worktreeConfig', 'true')
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first), JSON.stringify(first))
  if ('error' in first) return
  git(first.cwd, 'config', '--worktree', 'core.sshCommand', 'echo hi')
  const again = await ensureWorktree(dir, 'alpha')
  assert.ok('error' in again, JSON.stringify(again))
})

inRepo('GIT_DIR in the environment does not redirect git', async (dir) => {
  const other = mkdtempSync(join(tmpdir(), 'jarvis-wt-other-'))
  const saved = process.env.GIT_DIR
  try {
    git(other, 'init', '-b', 'trunk')
    process.env.GIT_DIR = join(other, '.git')
    const first = await ensureWorktree(dir, 'alpha')
    assert.ok(!('error' in first), JSON.stringify(first))
    const again = await ensureWorktree(dir, 'alpha')
    assert.ok(!('error' in again), JSON.stringify(again))
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = saved
    rmSync(other, { recursive: true, force: true })
  }
  assert.equal(git(join(dir, '.claude', 'worktrees', 'alpha'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'jarvis/alpha')
})

/** A linked worktree reads its own <git dir>/info/attributes, not the project's, so the filter must be set there. */
function filterInWorktree(dir: string, wt: string) {
  const info = join(dir, '.git', 'worktrees', wt, 'info')
  mkdirSync(info, { recursive: true })
  writeFileSync(join(info, 'attributes'), '* filter=x\n')
}

/** Gives a.txt in `folder` the same content but a later mtime, so git must run a clean filter to learn it is unchanged. */
function needsContentCheck(folder: string) {
  // The same bytes as checked out (a global autocrlf makes them CRLF); a different size would show as modified without a content check.
  writeFileSync(join(folder, 'a.txt'), readFileSync(join(folder, 'a.txt')))
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(folder, 'a.txt'), later, later)
}

/** A safe repo where `* filter=x` is set and, right after hardenedGit's first check, a filter driver is added to the config.
 * The body gets the marker path (the driver writes it) and a function that arms the change. */
function between(name: string, body: (dir: string, marker: string, arm: () => void) => Promise<void>) {
  inRepo(name, async (dir) => {
    const markerDir = mkdtempSync(join(tmpdir(), 'jarvis-wt-marker-'))
    const marker = join(markerDir, 'marker.txt')
    try {
      writeFileSync(join(dir, '.git', 'info', 'attributes'), '* filter=x\n')
      const arm = () => {
        testHooks.afterCheck = () => {
          git(dir, 'config', 'filter.x.clean', `echo ran > "${fwd(marker)}"; cat`)
        }
      }
      await body(dir, marker, arm)
    } finally {
      testHooks.afterCheck = undefined
      rmSync(markerDir, { recursive: true, force: true })
    }
  })
}

between('changedFiles: a config change after the check is not run', async (dir, marker, arm) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first), JSON.stringify(first))
  if ('error' in first) return
  filterInWorktree(dir, 'alpha')
  needsContentCheck(first.cwd)
  arm()
  const r = await changedFiles(dir, 'alpha')
  assert.equal(existsSync(marker), false)
  assert.equal(r, null)
})

between('mainChangedFiles: a config change after the check is not run', async (dir, marker, arm) => {
  needsContentCheck(dir)
  arm()
  const r = await mainChangedFiles(dir)
  assert.equal(existsSync(marker), false)
  assert.equal(r, null)
})

between('ensureWorktree reuse: a config change after the check is not run', async (dir, marker, arm) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first), JSON.stringify(first))
  if ('error' in first) return
  filterInWorktree(dir, 'alpha')
  needsContentCheck(first.cwd)
  arm()
  const again = await ensureWorktree(dir, 'alpha')
  assert.equal(existsSync(marker), false)
  assert.ok('error' in again, JSON.stringify(again))
})

between('worktreeGit: the runner refuses a call after the config changed', async (dir, marker, arm) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first), JSON.stringify(first))
  if ('error' in first) return
  filterInWorktree(dir, 'alpha')
  needsContentCheck(first.cwd)
  arm()
  const runner = await worktreeGit(dir, 'alpha')
  assert.ok(runner)
  if (!runner) return
  await assert.rejects(runner(['status', '--porcelain']))
  assert.equal(existsSync(marker), false)
})

between('changedFiles: a .git file repointed after the check is refused (verify fails)', async (dir) => {
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first), JSON.stringify(first))
  if ('error' in first) return
  // The settings stay safe; only the link changes, so only verify() can refuse.
  testHooks.afterCheck = () => {
    writeFileSync(join(first.cwd, '.git'), `gitdir: ${fwd(join(dir, '.git', 'worktrees', 'elsewhere'))}\n`)
  }
  assert.equal(await changedFiles(dir, 'alpha'), null)
})

between('changedFiles: a worktree-scope setting added after the check is refused', async (dir, marker) => {
  git(dir, 'config', 'extensions.worktreeConfig', 'true')
  const first = await ensureWorktree(dir, 'alpha')
  assert.ok(!('error' in first), JSON.stringify(first))
  if ('error' in first) return
  filterInWorktree(dir, 'alpha')
  needsContentCheck(first.cwd)
  testHooks.afterCheck = () => {
    git(first.cwd, 'config', '--worktree', 'filter.x.clean', `echo ran > "${fwd(marker)}"; cat`)
  }
  const r = await changedFiles(dir, 'alpha')
  assert.equal(existsSync(marker), false)
  assert.equal(r, null)
})

inRepo('mainChangedFiles refuses an unsafe config set before the call', async (dir) => {
  const markerDir = mkdtempSync(join(tmpdir(), 'jarvis-wt-marker-'))
  try {
    const marker = join(markerDir, 'marker.txt')
    writeFileSync(join(dir, '.git', 'info', 'attributes'), '* filter=x\n')
    git(dir, 'config', 'filter.x.clean', `echo ran > "${fwd(marker)}"; cat`)
    needsContentCheck(dir)
    assert.equal(await mainChangedFiles(dir), null)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(markerDir, { recursive: true, force: true })
  }
})

inRepo('mainChangedFiles refuses a .git that is a junction', async (dir) => {
  const dir2 = mkdtempSync(join(tmpdir(), 'jarvis-wt-link-'))
  try {
    symlinkSync(join(dir, '.git'), join(dir2, '.git'), 'junction')
    assert.equal(await mainChangedFiles(dir2), null)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

inRepo('mainChangedFiles refuses a .git that is a file', async (dir) => {
  const dir2 = mkdtempSync(join(tmpdir(), 'jarvis-wt-file-'))
  try {
    writeFileSync(join(dir2, '.git'), `gitdir: ${fwd(join(dir, '.git'))}\n`)
    assert.equal(await mainChangedFiles(dir2), null)
  } finally {
    rmSync(dir2, { recursive: true, force: true })
  }
})

inRepo('mainChangedFiles lists modified and untracked files of a safe repo', async (dir) => {
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  writeFileSync(join(dir, 'b.txt'), 'new\n')
  const files = await mainChangedFiles(dir)
  assert.deepEqual([...(files ?? [])].sort(), ['a.txt', 'b.txt'])
})
