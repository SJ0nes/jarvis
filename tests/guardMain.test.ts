import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { needsUser, decide, currentBranch } from '../hooks/guard.mjs'
import { resolve } from 'node:path'

const MOVE = /moving main without a merge/
const TOOLS = ['Bash', 'PowerShell']
const why = (tool: string, c: string, branch?: string) => needsUser(tool, { command: c }, [], branch === undefined ? {} : { branch })
const asks = (c: string, branch?: string) => {
  for (const tool of TOOLS) assert.match(String(why(tool, c, branch)), MOVE, `${tool}: ${c} (${branch ?? 'no branch'})`)
}
const runs = (c: string, branch?: string) => {
  for (const tool of TOOLS) assert.equal(why(tool, c, branch), null, `${tool}: ${c} (${branch ?? 'no branch'})`)
}

test('any git pull asks, however it is written', () => {
  for (const c of ['git pull', 'git pull origin main', 'git pull --rebase', 'git -C app pull', 'npm test && git pull', 'git "pull"', 'sh -c "git pull"', 'git.exe pull']) asks(c)
})

test('git update-ref naming main or master asks', () => {
  for (const c of ['git update-ref refs/heads/main abc123', 'git update-ref main abc123', 'git update-ref refs/heads/master abc123', 'git update-ref -m why master abc123']) asks(c)
  asks('git update-ref refs/heads/feature abc123')
})

test('git symbolic-ref asks when it points a ref at main or master, or makes main itself a pointer', () => {
  for (const c of ['git symbolic-ref refs/heads/x refs/heads/main', 'git symbolic-ref HEAD refs/heads/master', 'git symbolic-ref -m why HEAD main', 'git symbolic-ref refs/heads/main refs/heads/other', 'git symbolic-ref master feat', 'git symbolic-ref -d refs/heads/main']) asks(c)
  for (const c of ['git symbolic-ref HEAD', 'git symbolic-ref HEAD refs/heads/feat', 'git symbolic-ref --short HEAD']) runs(c)
})

test('git branch forcing, moving or copying onto main or master asks', () => {
  for (const c of ['git branch -f main abc', 'git branch --force master abc', 'git branch -M main', 'git branch -m old main', 'git branch --move x master', 'git branch -c x main', 'git branch -C x main', 'git branch --copy x main']) asks(c)
  for (const c of ['git branch feature', 'git branch -f feature abc', 'git branch -m old new', 'git branch', 'git branch --list main', 'git branch -d feature']) runs(c)
})

test('git checkout -B and git switch -C onto main or master ask', () => {
  for (const c of ['git checkout -B main', 'git checkout -B master origin/x', 'git switch -C main', 'git switch --force-create master', 'git switch -C main abc']) asks(c)
  for (const c of ['git checkout -b feat', 'git checkout -B feat', 'git switch main', 'git switch -c feat', 'git switch -C feat', 'git checkout main']) runs(c)
})

test('bundled short flags and --stdin do not hide a move of main', () => {
  for (const c of ['git checkout -fB main', 'git checkout -qfB main origin/x', 'git checkout -Bmain', 'git switch -fC main', 'git switch --force-create=main', 'git switch -fCmain', 'git update-ref --stdin', 'git update-ref -z --stdin']) asks(c)
  for (const c of ['git checkout -fBfeat', 'git switch -fC feat', 'git switch --force-create=feat', 'git checkout -b feature', 'git switch -c feature']) runs(c)
})

test('the last forced-create flag counts, and so does every one before it', () => {
  for (const c of ['git checkout -Bfeat -B main', 'git switch -Cx -C main', 'git checkout -B feat -B main', 'git switch -C main -C x']) asks(c)
  runs('git checkout -Bfeat -Bother')
})

test('update-ref of HEAD asks, and shortened long options count', () => {
  for (const c of ['git update-ref HEAD abc123', 'git update-ref head abc123', 'git update-ref --st', 'git update-ref --std', 'git update-ref --s']) asks(c)
  for (const c of ['git switch --force-cr main', 'git switch --force-cr=main', 'git switch --force- main', 'git switch --force-create main']) asks(c)
  for (const c of ['git switch --force main', 'git switch --force-cr=feat']) runs(c)
  asks('git update-ref --no-deref refs/heads/feature abc')
})

test('currentBranch counts a folder change however it is written', () => {
  const never = () => {
    throw new Error('reader must not be called')
  }
  const ev = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() })
  const cmds = [
    'bash -c "cd ../other && git reset --hard HEAD~3"',
    '& {cd x; git reset --hard y}',
    'Microsoft.PowerShell.Management\\Set-Location x; git reset --hard y',
    "'cd' x; git reset --hard y",
    'cd..; git reset --hard HEAD~3',
    'cd\\; git reset --hard y',
    'cmd /c "cd\\x&git reset --hard y"',
    'Pop-Location; git reset --hard y',
    'cd\tx; git reset --hard y',
    'cd x\ngit reset --hard y',
    'git -C featrepo status; git reset --hard HEAD~3'
  ]
  for (const c of cmds) assert.equal(currentBranch(ev(c), never), 'main', c)
  assert.equal(currentBranch(ev('git reset --hard abcd'), () => 'feature'), 'feature')
})

test('currentBranch fails closed when the folder or git dir may change before git runs', () => {
  const never = () => {
    throw new Error('reader must not be called')
  }
  const ev = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() })
  for (const c of ['cd other && git reset --hard x', 'pushd o; git rebase x', 'git -C a -C b reset --hard x', 'git --git-dir=o/.git reset --hard x', 'GIT_DIR=o git cherry-pick x', 'Set-Location o; git reset --hard x'])
    assert.equal(currentBranch(ev(c), never), 'main', c)
  assert.equal(currentBranch(ev('git reset --hard x'), () => 'feature'), 'feature')
  let seen = ''
  assert.equal(
    currentBranch(ev('git -C sub reset --hard x'), (d: string) => ((seen = d), 'feature')),
    'feature'
  )
  assert.equal(seen, resolve(process.cwd(), 'sub'))
})

test('currentBranch reads the branch only for one plain git call', () => {
  const ev = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() })
  const never = () => {
    throw new Error('reader must not be called')
  }
  const cmds = [
    "c''d ../other; git reset --hard HEAD~3",
    '``c`d ../other; git reset --hard HEAD~3``',
    'pwsh -wd ../other -c "git reset --hard HEAD~3"',
    'ls -C featrepo; git reset --hard HEAD~3',
    'git "-C" mainrepo reset --hard HEAD~3',
    'GIT_DIR=x git reset --hard y',
    'git -c core.worktree=x reset --hard y',
    'git -C a -C b reset --hard y',
    'git --git-dir=x reset --hard y',
    'git reset --hard HEAD~3 && echo ok'
  ]
  for (const c of cmds) assert.equal(currentBranch(ev(c), never), 'main', c)
  for (const c of ['git reset --hard HEAD~3', 'git -C ../feat reset --hard HEAD~1', 'git rebase main', 'git cherry-pick abc123']) {
    for (const t of [c, `  ${c}  `]) {
      let calls = 0
      assert.equal(currentBranch(ev(t), () => (calls++, 'feature')), 'feature', t)
      assert.equal(calls, 1, t)
    }
  }
})

test('currentBranch reads a -C value only when it is plainly a path', () => {
  const ev = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() })
  const never = () => {
    throw new Error('reader must not be called')
  }
  for (const c of ['git -C ~/x reset --hard y', 'git -C feat* reset --hard y', 'git -C feat\\repo reset --hard y', 'git -C %X% reset --hard y', 'git -C a?b reset --hard y'])
    assert.equal(currentBranch(ev(c), never), 'main', c)
  for (const c of ['git -C ../feat reset --hard y', 'git -C C:/work/feat reset --hard y']) assert.equal(currentBranch(ev(c), () => 'feature'), 'feature', c)
})

test('shortened git branch long options ask like the full names', () => {
  for (const c of ['git branch --forc main HEAD~3', 'git branch --mov x main', 'git branch --cop x main', 'git branch --f main abc', 'git branch --move=x main']) asks(c)
  runs('git branch --list main')
})

test('update-ref of a ref ending in HEAD asks', () => {
  for (const c of ['git update-ref main-worktree/HEAD abc123', 'git update-ref worktrees/x/HEAD abc123', 'git update-ref HEAD abc123', 'git update-ref worktrees/x/head abc123']) asks(c)
})

test('git fetch into a local main or master asks', () => {
  for (const c of ['git fetch origin x:main', 'git fetch origin +x:refs/heads/main', 'git fetch origin main:main', 'git fetch origin a:master', 'git fetch origin +refs/heads/x:refs/heads/master']) asks(c)
  for (const c of ['git fetch origin', 'git fetch', 'git fetch origin main', 'git fetch origin main:refs/remotes/origin/main', 'git fetch https://example.com/r.git']) runs(c)
})

test('git rebase naming main or master as the branch to rebase asks, on any branch', () => {
  for (const c of ['git rebase origin/x main', 'git rebase --onto y x master']) asks(c, 'feature')
  runs('git rebase main', 'feature')
})

test('rebase, reset and cherry-pick ask while main or master is checked out', () => {
  for (const branch of ['main', 'master']) {
    for (const c of ['git rebase origin/x', 'git rebase -i HEAD~3', 'git reset --hard HEAD~1', 'git reset HEAD~1', 'git reset --soft HEAD', 'git reset --hard', 'git reset abc123', 'git cherry-pick abc123', 'git -C app cherry-pick abc', 'git add a && git reset --hard HEAD~2']) asks(c, branch)
  }
})

test('resets that do not move the branch run on main', () => {
  for (const c of ['git reset', 'git reset -q', 'git reset -- file', 'git reset HEAD', 'git reset HEAD file', 'git reset -q HEAD', 'git reset -q -- a b']) runs(c, 'main')
})

test('the same commands on a feature branch run', () => {
  for (const c of ['git reset --hard HEAD~1', 'git rebase origin/x', 'git cherry-pick abc123', 'git reset --soft HEAD~1']) runs(c, 'feature')
})

test('plain commits and everyday commands on main run', () => {
  for (const c of ['git commit -m "fix git pull bug"', 'git commit -am x', 'git status', 'git add -A', 'git log --oneline', 'git diff', 'git merge-base a b']) runs(c, 'main')
  runs('git commit -m x')
})

test('decide passes the injected branch to the rule', () => {
  const ev = { tool_name: 'Bash', tool_input: { command: 'git reset --hard HEAD~1' } }
  const onMain = decide(ev, undefined, undefined, { branch: 'main' })
  assert.equal(onMain.allow, false)
  assert.match(onMain.reason, MOVE)
  assert.ok(onMain.key)
  assert.equal(decide(ev, undefined, undefined, { branch: 'feature' }).allow, true)
})
