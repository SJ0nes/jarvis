// What a main-checkout lead has changed since its task began. Each test runs in its own throwaway git repo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mainBase, mainChangesSince, type MainBase } from '../src/main/mainChanges.ts'

const IDENT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')]
const git = (cwd: string, args: string[], env: Record<string, string> = {}): string =>
  execFileSync('git', ['-C', cwd, ...IDENT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim()

function commit(dir: string, file: string, env: Record<string, string> = {}): void {
  writeFileSync(join(dir, file), `${file}\n`)
  git(dir, ['add', file])
  git(dir, ['commit', '-m', file], env)
}

/** Makes a repo on main with two committed files, runs the body, then removes it. */
function inRepo(name: string, body: (dir: string) => Promise<void>) {
  test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-main-'))
    try {
      git(dir, ['init', '-b', 'main'])
      commit(dir, 'a.txt')
      commit(dir, 'b.txt')
      await body(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

async function baseOf(dir: string): Promise<{ base: MainBase; since: () => Promise<string[] | null> }> {
  const start = Date.now()
  const base = await mainBase(dir)
  assert.ok(base)
  return { base, since: async () => (await mainChangesSince(dir, base, start))?.sort() ?? null }
}

inRepo('what was already uncommitted, untracked or deleted is not counted', async (dir) => {
  writeFileSync(join(dir, 'a.txt'), 'edited before\n')
  writeFileSync(join(dir, 'new.txt'), 'untracked before\n')
  unlinkSync(join(dir, 'b.txt'))
  const { since } = await baseOf(dir)
  assert.deepEqual(await since(), [])
})

inRepo('a file already uncommitted and changed again is counted', async (dir) => {
  writeFileSync(join(dir, 'a.txt'), 'edited before\n')
  writeFileSync(join(dir, 'new.txt'), 'untracked before\n')
  const { since } = await baseOf(dir)
  writeFileSync(join(dir, 'a.txt'), 'edited before, and again\n')
  unlinkSync(join(dir, 'new.txt'))
  writeFileSync(join(dir, 'new.txt'), 'untracked before, and longer\n')
  assert.deepEqual(await since(), ['a.txt', 'new.txt'])
})

inRepo('a new edit and a new commit are counted; worktree folders are not', async (dir) => {
  const { since } = await baseOf(dir)
  writeFileSync(join(dir, 'a.txt'), 'edited\n')
  commit(dir, 'own.txt')
  mkdirSync(join(dir, '.claude', 'worktrees', 'x'), { recursive: true })
  writeFileSync(join(dir, '.claude', 'worktrees', 'x', 'f.txt'), 'x')
  assert.deepEqual(await since(), ['a.txt', 'own.txt'])
})

inRepo("a next task's baseline keeps the lead's own uncommitted work counted, not the dirt from before its first", async (dir) => {
  writeFileSync(join(dir, 'a.txt'), 'dirt before the first task\n')
  const first = await mainBase(dir)
  writeFileSync(join(dir, 'b.txt'), 'edited in the first task\n')
  writeFileSync(join(dir, 'new.txt'), 'made in the first task\n')
  const second = await mainBase(dir, Promise.resolve(first))
  assert.ok(second)
  assert.deepEqual((await mainChangesSince(dir, second, Date.now()))?.sort(), ['b.txt', 'new.txt'])
  // And so on into a third task.
  const third = await mainBase(dir, Promise.resolve(second))
  assert.ok(third)
  assert.deepEqual((await mainChangesSince(dir, third, Date.now()))?.sort(), ['b.txt', 'new.txt'])
})

inRepo('commits from before the start are not counted, on a side branch off main either', async (dir) => {
  git(dir, ['checkout', '-b', 'feature'])
  commit(dir, 'earlier.txt')
  const { since } = await baseOf(dir)
  assert.deepEqual(await since(), [])
})

inRepo('a fast-forwarded commit on a remote-tracking ref, or an old one, is not counted', async (dir) => {
  git(dir, ['checkout', '-b', 'other'])
  const old = '2001-01-01T00:00:00Z'
  commit(dir, 'old.txt', { GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old })
  git(dir, ['checkout', 'main'])
  const { base, since } = await baseOf(dir)
  git(dir, ['merge', '--ff-only', 'other'])
  assert.deepEqual(await since(), [])
  git(dir, ['checkout', 'other'])
  commit(dir, 'pulled.txt')
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  git(dir, ['checkout', 'main'])
  git(dir, ['merge', '--ff-only', 'other'])
  assert.notEqual(git(dir, ['rev-parse', 'HEAD']), base.head)
  assert.deepEqual(await since(), [])
  commit(dir, 'own.txt')
  assert.deepEqual(await since(), ['own.txt'])
})

inRepo('an unsafe config reads as null, for the baseline and after it', async (dir) => {
  const { base } = await baseOf(dir)
  git(dir, ['config', 'filter.x.clean', 'cat'])
  assert.equal(await mainBase(dir), null)
  assert.equal(await mainChangesSince(dir, base, Date.now()), null)
})
