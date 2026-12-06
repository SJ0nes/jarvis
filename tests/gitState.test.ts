import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePorcelain, readGit } from '../src/main/gitState.ts'
import { testHooks } from '../src/main/leadWorktree.ts'

const sh = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' })
}
const tmp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-git-'))
const repo = (): string => {
  const d = tmp()
  sh(d, 'init', '-q')
  return d
}

test('a folder that is not a repository reads as not a repo, without an error', async () => {
  const d = tmp()
  try {
    assert.deepEqual(await readGit(d), { repo: false, dirty: [], newestDirtyMs: null, headMs: null })
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('a repo with no commits has no head time', async () => {
  const d = repo()
  try {
    const g = await readGit(d)
    assert.equal(g.repo, true)
    assert.equal(g.headMs, null)
    assert.deepEqual(g.dirty, [])
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('clean after a commit, then dirty after an edit', async () => {
  const d = repo()
  try {
    writeFileSync(join(d, 'a.txt'), 'one')
    sh(d, 'add', 'a.txt')
    sh(d, 'commit', '-q', '-m', 'one')
    const clean = await readGit(d)
    assert.deepEqual(clean.dirty, [])
    assert.equal(clean.newestDirtyMs, null)
    assert.ok(clean.headMs !== null && clean.headMs > 0)
    writeFileSync(join(d, 'a.txt'), 'two')
    const dirty = await readGit(d)
    assert.deepEqual(dirty.dirty, ['a.txt'])
    assert.ok(dirty.newestDirtyMs !== null && dirty.newestDirtyMs >= dirty.headMs! - 1000)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('an untracked file older than the last commit is dirty but older than head', async () => {
  const d = repo()
  try {
    const old = join(d, 'old.txt')
    writeFileSync(old, 'x')
    const past = new Date(Date.now() - 3_600_000)
    utimesSync(old, past, past)
    writeFileSync(join(d, 'b.txt'), 'b')
    sh(d, 'add', 'b.txt')
    sh(d, 'commit', '-q', '-m', 'b')
    const g = await readGit(d)
    assert.deepEqual(g.dirty, ['old.txt'])
    assert.ok(g.headMs !== null && g.newestDirtyMs !== null && g.headMs > g.newestDirtyMs)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('a new file inside a new folder is listed on its own, with its own time', async () => {
  const d = repo()
  try {
    writeFileSync(join(d, 'a.txt'), 'one')
    sh(d, 'add', 'a.txt')
    sh(d, 'commit', '-q', '-m', 'one')
    mkdirSync(join(d, 'fresh'))
    writeFileSync(join(d, 'fresh', 'inner.txt'), 'x')
    const g = await readGit(d)
    assert.deepEqual(g.dirty, ['fresh/inner.txt'])
    assert.ok(g.newestDirtyMs !== null)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('a deleted file cannot be timed, so the newest time is null', async () => {
  const d = repo()
  try {
    writeFileSync(join(d, 'a.txt'), 'one')
    sh(d, 'add', 'a.txt')
    sh(d, 'commit', '-q', '-m', 'one')
    rmSync(join(d, 'a.txt'))
    const g = await readGit(d)
    assert.deepEqual(g.dirty, ['a.txt'])
    assert.equal(g.newestDirtyMs, null)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('a rename entry gives the new path once and skips the old one', () => {
  assert.deepEqual(parsePorcelain('R  new.txt\0old.txt\0?? other.txt\0 M third.txt\0'), ['new.txt', 'other.txt', 'third.txt'])
  assert.deepEqual(parsePorcelain(''), [])
})

/** A repo with a committed a.txt whose content git must check through a clean filter (`* filter=x`), and a marker path
 * the filter would write. Runs the body, then cleans up and resets the test hook. */
async function withFilterRepo(body: (d: string, marker: string, setFilter: () => void) => Promise<void>): Promise<void> {
  const d = repo()
  const markerDir = tmp()
  const marker = join(markerDir, 'marker.txt')
  try {
    writeFileSync(join(d, 'a.txt'), 'one\n')
    sh(d, 'add', 'a.txt')
    sh(d, 'commit', '-q', '-m', 'one')
    writeFileSync(join(d, '.git', 'info', 'attributes'), '* filter=x\n')
    // Same bytes, later mtime: git has to run the filter to learn the file is unchanged.
    writeFileSync(join(d, 'a.txt'), readFileSync(join(d, 'a.txt')))
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(d, 'a.txt'), later, later)
    await body(d, marker, () => sh(d, 'config', 'filter.x.clean', `echo ran > "${marker.replace(/\\/g, '/')}"; cat`))
  } finally {
    testHooks.afterCheck = undefined
    rmSync(d, { recursive: true, force: true })
    rmSync(markerDir, { recursive: true, force: true })
  }
}

test('a filter the lead set before the read is refused and never run', async () => {
  await withFilterRepo(async (d, marker, setFilter) => {
    setFilter()
    const g = await readGit(d)
    assert.equal(existsSync(marker), false)
    assert.equal(g.repo, false)
    assert.match(g.error ?? '', /not known to be harmless/)
  })
})

test('a filter set after the settings check is refused and never run', async () => {
  await withFilterRepo(async (d, marker, setFilter) => {
    testHooks.afterCheck = setFilter
    const g = await readGit(d)
    assert.equal(existsSync(marker), false)
    assert.equal(g.repo, false)
    assert.ok(g.error)
  })
})

test('a folder inside a repository, without its own .git, is not read', async () => {
  const d = repo()
  try {
    mkdirSync(join(d, 'sub'))
    const g = await readGit(join(d, 'sub'))
    assert.equal(g.repo, false)
    assert.match(g.error ?? '', /not the top of its repository/)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('a lead worktree under .claude/worktrees is read, and its dirty file is listed', async () => {
  const d = repo()
  try {
    writeFileSync(join(d, 'a.txt'), 'one\n')
    sh(d, 'add', 'a.txt')
    sh(d, 'commit', '-q', '-m', 'one')
    const wt = join(d, '.claude', 'worktrees', 'wt')
    mkdirSync(join(d, '.claude', 'worktrees'), { recursive: true })
    sh(d, 'worktree', 'add', '-q', wt, '-b', 'lead-wt')
    writeFileSync(join(wt, 'new.txt'), 'dirty\n')
    const g = await readGit(wt)
    assert.equal(g.error, undefined)
    assert.equal(g.repo, true)
    assert.deepEqual(g.dirty, ['new.txt'])
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('a folder whose .git is a file but is not under .claude/worktrees is refused', async () => {
  const d = repo()
  const out = tmp()
  try {
    writeFileSync(join(d, 'a.txt'), 'one\n')
    sh(d, 'add', 'a.txt')
    sh(d, 'commit', '-q', '-m', 'one')
    const wt = join(out, 'elsewhere')
    sh(d, 'worktree', 'add', '-q', wt, '-b', 'other')
    assert.ok(existsSync(join(wt, '.git')))
    const g = await readGit(wt)
    assert.equal(g.repo, false)
    assert.match(g.error ?? '', /not known to be harmless/)
  } finally {
    rmSync(d, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})

test('a missing folder is an error, not a crash', async () => {
  const g = await readGit(join(tmpdir(), 'jarvis-no-such-folder-xyz'))
  assert.equal(g.repo, false)
  assert.ok(g.error)
})
