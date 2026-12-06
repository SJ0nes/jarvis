import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, readBranch } from '../hooks/guard.mjs'

const base = mkdtempSync(join(tmpdir(), 'jarvis-lr-'))
// Pin git's config so the machine's own global and system settings cannot change a result.
const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
writeFileSync(join(base, 'gitconfig'), '')
process.env.GIT_CONFIG_GLOBAL = join(base, 'gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'
after(() => {
  for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.nosystem]] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(base, { recursive: true, force: true })
})

const gitId = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...gitId, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

interface Repo {
  project: string
  wt: string
  h: string
  hB: string
  branch: string
  runs: (command: string, cwd?: string) => void
  asks: (command: string, cwd?: string) => void
}

/** A temp repo: main, feature-a (one commit), feature-b, task/feel-tokens, feat/lab-shell, feat/lab-proxy, with the
 * project root on feature-b and a worktree w1 on `wtBranch` (branched from feature-a). */
function mkRepo(name: string, wtBranch = 'wt-branch'): Repo {
  const project = join(base, name)
  mkdirSync(project, { recursive: true })
  git(base, 'init', '-q', '-b', 'main', project)
  writeFileSync(join(project, 'a.txt'), 'a')
  git(project, 'add', 'a.txt')
  git(project, 'commit', '-q', '-m', 'root')
  git(project, 'checkout', '-q', '-b', 'feature-a')
  writeFileSync(join(project, 'a2.txt'), 'a2')
  git(project, 'add', 'a2.txt')
  git(project, 'commit', '-q', '-m', 'on a')
  const h = git(project, 'rev-parse', '--short=10', 'HEAD')
  git(project, 'checkout', '-q', '-b', 'feature-b')
  writeFileSync(join(project, 'b2.txt'), 'b2')
  git(project, 'add', 'b2.txt')
  git(project, 'commit', '-q', '-m', 'on b')
  const hB = git(project, 'rev-parse', '--short=10', 'HEAD')
  for (const b of ['task/feel-tokens', 'feat/lab-shell', 'feat/lab-proxy']) git(project, 'branch', b)
  appendFileSync(join(project, '.git', 'info', 'exclude'), '.claude/\n')
  const wt = join(project, '.claude', 'worktrees', 'w1')
  git(project, 'worktree', 'add', '-q', '-b', wtBranch, wt, 'feature-a')
  const ask = (command: string, cwd: string): { allow: boolean; key?: string } => {
    const event = { tool_name: 'Bash', tool_input: { command }, cwd, session_id: 's1' }
    const head = readBranch(event)
    return decide(event, join(base, 'approvals.json'), undefined, { project, branch: head.name, branchKnown: head.known })
  }
  const runs = (command: string, cwd = wt): void => assert.equal(ask(command, cwd).allow, true, command)
  const asks = (command: string, cwd = wt): void => {
    const d = ask(command, cwd)
    assert.equal(d.allow, false, command)
    assert.match(String(d.key), /^[0-9a-f]{16}$/, command)
  }
  return { project, wt, h, hB, branch: wtBranch, runs, asks }
}

/** The four commands a lead really ran, with refs that exist in mkRepo. The rebase names the branch checked out in the
 * worktree (`branch`), since a trailing branch that is not the checked-out one asks. */
const real = (r: Repo, branch = r.branch): string[] => [
  `git cherry-pick ${r.h} ${r.hB} ${r.h} ${r.hB}; git status -sb`,
  `git cherry-pick -n ${r.hB} 2>&1 | tail -15`,
  `git cherry-pick ${r.h}..task/feel-tokens && git log --oneline -8`,
  `git rebase --onto feat/lab-shell ${r.h} ${branch} 2>&1 | tail -15`
]

const r = mkRepo('proj')

test('the real commands run in a worktree on a clean feature branch', () => {
  for (const c of real(r)) r.runs(c)
})

test('the other trailers run', () => {
  r.runs(`git cherry-pick ${r.hB} | tail -5`)
  r.runs('git merge feature-b; git status')
  r.runs('git merge feature-b; git status --short')
  r.runs('git merge feature-b && git log --oneline')
  r.runs('git rebase --abort 2>&1 | tail -5')
  r.runs('git rebase --onto feature-b feature-a | tail -3')
  r.runs('git rebase --onto feature-b feature-a wt-branch | tail -3')
  r.runs(`git cherry-pick --no-commit ${r.hB} | tail -3`)
})

test('plain forms keep today: a plain rebase or cherry-pick on a feature branch runs', () => {
  r.runs('git rebase feat/lab-shell')
  r.runs('git rebase feat/lab-shell', r.project)
  r.runs(`git cherry-pick -n ${r.hB}`)
})

test('at the project root each real command asks', () => {
  for (const c of real(r)) r.asks(c, r.project)
})

test('naming main, an unsafe option or a wrong shape asks', () => {
  r.asks('git cherry-pick feature-a..main && git log --oneline')
  r.asks('git cherry-pick main..feature-b && git log --oneline')
  r.asks('git cherry-pick main 2>&1 | tail -5')
  r.asks('git rebase --onto main feature-a 2>&1 | tail -5')
  r.asks('git rebase --onto feature-b main 2>&1 | tail -5')
  r.asks('git rebase feature-a main 2>&1 | tail -5')
  r.asks('git rebase feature-a feature-b 2>&1 | tail -3')
  r.asks('git rebase --onto feature-b feature-a feature-b | tail -3')
  r.asks(`git cherry-pick ${r.hB} | head -5`)
  r.asks(`git cherry-pick ${r.hB} 2>&1 | head -5`)
  r.asks(`git cherry-pick ${r.hB} | head -n 5`)
  r.asks('git rebase origin/main 2>&1 | tail -5')
  r.asks('git rebase -i feature-a 2>&1 | tail -5')
  r.asks('git rebase --exec ls feature-a | tail -5')
  r.asks('git rebase -x ls feature-a | tail -5')
  r.asks('git rebase --root | tail -5')
  r.asks('git rebase --onto=feature-b feature-a | tail -5')
  r.asks('git rebase --abort feature-a | tail -5')
  r.asks(`git rebase feature-a ${r.h} | tail -5`)
  r.asks('git cherry-pick feature-a...feature-b | tail -5')
  r.asks('git cherry-pick ..feature-b | tail -5')
  r.asks('git cherry-pick feature-a.. | tail -5')
  r.asks('git cherry-pick feature-a..nope | tail -5')
  r.asks('git cherry-pick -m 1 feature-a | tail -5')
})

test('other shell syntax asks', () => {
  r.asks(`git cherry-pick ${r.h}; git push`)
  r.asks(`git cherry-pick ${r.h} && git log --oneline; rm -rf x`)
  r.asks(`git cherry-pick ${r.h} | tail -5; git status`)
  r.asks(`git switch -c x y && git cherry-pick ${r.h}`)
  r.asks(`git cherry-pick ${r.h} | tail -5x`)
  r.asks(`git cherry-pick ${r.h} | tail -5 | cat`)
  r.asks(`git cherry-pick ${r.h} | tee out`)
  r.asks(`git cherry-pick ${r.h}; git status -z`)
  r.asks(`cd ${r.wt} && git cherry-pick ${r.h} | tail -5`)
})

test('a dirty tree asks', () => {
  writeFileSync(join(r.wt, 'new.txt'), 'x')
  for (const c of real(r)) r.asks(c)
  rmSync(join(r.wt, 'new.txt'))
  for (const c of real(r)) r.runs(c)
})

test('mid-conflict a continue with a trailer asks', () => {
  const c = mkRepo('conf')
  writeFileSync(join(c.wt, 'a.txt'), 'wt side')
  git(c.wt, 'commit', '-q', '-a', '-m', 'wt change')
  git(c.project, 'checkout', '-q', '-b', 'other', 'feature-a')
  writeFileSync(join(c.project, 'a.txt'), 'other side')
  git(c.project, 'commit', '-q', '-a', '-m', 'other change')
  git(c.project, 'checkout', '-q', 'feature-b')
  assert.throws(() => git(c.wt, 'rebase', 'other'))
  c.asks('git rebase --continue 2>&1 | tail -5')
  c.asks('git rebase --skip 2>&1 | tail -5')
  c.asks('git rebase --abort 2>&1 | tail -5')
  git(c.wt, 'rebase', '--abort')
  c.runs('git rebase --continue 2>&1 | tail -5')
})

test('the checked-out branch being the remote default asks', () => {
  const t = mkRepo('trunkrepo', 'trunk')
  for (const c of real(t)) t.runs(c)
  git(t.project, 'remote', 'add', 'origin', 'https://example.invalid/x.git')
  git(t.project, 'update-ref', 'refs/remotes/origin/trunk', 'feature-a')
  git(t.project, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  for (const c of real(t)) t.asks(c)
  // Naming the default asks too, from a worktree on another branch.
  git(t.wt, 'branch', '-m', 'trunk', 'dev')
  for (const c of real(t, 'dev')) t.runs(c)
  t.asks('git rebase --onto trunk feature-a | tail -3')
  t.asks('git rebase --onto origin/trunk feature-a | tail -3')
  t.asks('git cherry-pick feature-a..trunk | tail -3')
  t.asks('git merge trunk | tail -3')
})

test('a plain rebase or reset on a remote default other than main asks', () => {
  const t = mkRepo('trunkplain', 'trunk')
  const plain = ['git rebase feat/lab-shell', 'git reset --hard feature-a', 'git reset feature-a', 'git rebase --onto feat/lab-shell feature-a']
  // No remote: behaviour unchanged.
  for (const c of plain) t.runs(c)
  git(t.project, 'remote', 'add', 'origin', 'https://example.invalid/p.git')
  // A remote with no HEAD ref and no branch of this name on it: runs.
  for (const c of plain) t.runs(c)
  // The same remote holding a branch of this name: it may be the default, so it asks.
  git(t.project, 'update-ref', 'refs/remotes/origin/trunk', 'feature-a')
  for (const c of plain) t.asks(c)
  git(t.project, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  for (const c of plain) t.asks(c)
  // A reset that moves nothing still runs on a branch that is not the default.
  git(t.wt, 'branch', '-m', 'trunk', 'dev')
  for (const c of plain) t.runs(c)
  t.runs('git reset')
})

test('a plain rebase or reset with a remote HEAD naming another branch runs', () => {
  const t = mkRepo('otherdefault', 'lead-x')
  git(t.project, 'remote', 'add', 'origin', 'https://example.invalid/o.git')
  git(t.project, 'update-ref', 'refs/remotes/origin/feature-a', 'feature-a')
  git(t.project, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feature-a')
  t.runs('git rebase feat/lab-shell')
  t.runs('git reset --hard feature-a')
  // A branch of the same name on the remote does not matter while HEAD is readable and names another.
  git(t.project, 'update-ref', 'refs/remotes/origin/lead-x', 'feature-a')
  t.runs('git rebase feat/lab-shell')
})

test('a remote whose HEAD cannot be read asks', () => {
  const n = mkRepo('nohead')
  for (const c of real(n)) n.runs(c)
  git(n.project, 'remote', 'add', 'origin', 'https://example.invalid/z.git')
  for (const c of real(n)) n.asks(c)
})
