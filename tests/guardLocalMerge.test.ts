import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, readBranch } from '../hooks/guard.mjs'

const base = mkdtempSync(join(tmpdir(), 'jarvis-lm-'))
const project = join(base, 'proj')
mkdirSync(project, { recursive: true })
after(() => rmSync(base, { recursive: true, force: true }))

const gitId = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...gitId, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

git(base, 'init', '-q', '-b', 'main', project)
writeFileSync(join(project, 'a.txt'), 'a')
git(project, 'add', 'a.txt')
git(project, 'commit', '-q', '-m', 'root')
git(project, 'branch', 'master')
git(project, 'branch', 'feature-a')
git(project, 'branch', 'feature-b')
git(project, 'branch', 'origin/x')
git(project, 'checkout', '-q', 'feature-a')
writeFileSync(join(project, 'a2.txt'), 'a2')
git(project, 'add', 'a2.txt')
git(project, 'commit', '-q', '-m', 'on a')
const hash = git(project, 'rev-parse', '--short=10', 'HEAD')
git(project, 'checkout', '-q', 'feature-b')
// The worktree folder sits inside the project; ignored files do not make the tree dirty.
appendFileSync(join(project, '.git', 'info', 'exclude'), '.claude/\n')
const wt = join(project, '.claude', 'worktrees', 'w1')
git(project, 'worktree', 'add', '-q', '-b', 'wt-branch', wt)

/** decide() for a command run in `cwd`, with the branch read the way the hook reads it. */
function ask(command: string, cwd = project, tweak: Record<string, unknown> = {}): { allow: boolean; key?: string } {
  const event = { tool_name: 'Bash', tool_input: { command }, cwd, session_id: 's1' }
  const head = readBranch(event)
  return decide(event, join(base, 'approvals.json'), undefined, { project, branch: head.name, branchKnown: head.known, ...tweak })
}
const runs = (command: string, cwd = project): void => assert.equal(ask(command, cwd).allow, true, command)
const asks = (command: string, cwd = project, tweak: Record<string, unknown> = {}): void => {
  const d = ask(command, cwd, tweak)
  assert.equal(d.allow, false, command)
  assert.match(String(d.key), /^[0-9a-f]{16}$/, command)
}

test('a plain merge or cherry-pick between local branches on a clean non-main branch runs', () => {
  runs('git merge feature-a')
  runs('git merge main')
  runs('git merge --no-ff --no-edit feature-a')
  runs(`git cherry-pick -x ${hash}`)
  runs('git merge feature-a', wt)
  runs('git merge main', wt)
  runs(`git cherry-pick -x ${hash}`, wt)
})

test('on main or master it still asks', () => {
  for (const b of ['main', 'master']) {
    git(project, 'checkout', '-q', b)
    asks('git merge feature-a')
    asks(`git cherry-pick -x ${hash}`)
  }
  git(project, 'checkout', '-q', 'feature-b')
})

test('an unknown branch asks', () => {
  asks('git merge feature-a', project, { branchKnown: false })
  asks('git merge feature-a', project, { branch: undefined, branchKnown: undefined })
})

test('a dirty tree asks: modified file, untracked file', () => {
  appendFileSync(join(project, 'a.txt'), 'more')
  asks('git merge feature-a')
  git(project, 'checkout', '--', 'a.txt')
  runs('git merge feature-a')
  writeFileSync(join(project, 'new.txt'), 'x')
  asks('git merge feature-a')
  rmSync(join(project, 'new.txt'))
  writeFileSync(join(wt, 'new.txt'), 'x')
  asks('git merge feature-a', wt)
  rmSync(join(wt, 'new.txt'))
  runs('git merge feature-a', wt)
})

test('other sources and shapes ask', () => {
  asks('git merge origin/main')
  asks('git merge origin/x2')
  asks('git merge FETCH_HEAD')
  asks('git merge no-such-branch')
  asks('git merge feature-a..feature-b')
  asks('git merge @{u}')
  asks('git -C . merge feature-a')
  asks('git -c core.editor=x merge feature-a')
  asks('git merge feature-a && git push')
  asks('git merge feature-a; echo hi')
  asks('git merge -s ours feature-a')
  asks('git merge -X theirs feature-a')
  asks('git merge')
  asks('git merge --abort feature-a')
  // Not on the allowlist, so each is left to the rules as before: a range on a feature branch is not one of them.
  for (const b of ['main', 'master']) {
    git(project, 'checkout', '-q', b)
    asks('git cherry-pick feature-a..feature-b')
    asks('git cherry-pick -n feature-a')
  }
  git(project, 'checkout', '-q', 'feature-b')
})

test('a ref spelled like a remote branch runs only when it is a local branch', () => {
  runs('git merge origin/x')
})

test('a repo whose config can run code asks', () => {
  git(project, 'config', 'filter.x.clean', 'cat')
  asks('git merge feature-a')
  git(project, 'config', '--unset', 'filter.x.clean')
  runs('git merge feature-a')
})

test('a subfolder asks', () => {
  mkdirSync(join(project, 'sub'), { recursive: true })
  asks('git merge feature-a', join(project, 'sub'))
})
