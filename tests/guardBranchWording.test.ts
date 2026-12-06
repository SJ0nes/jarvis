import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { needsUser, readBranch, currentBranch } from '../hooks/guard.mjs'

// Only the words of a refusal say which branch moves; whether a command is refused is unchanged.
const UNREAD = 'the checked-out branch (Jarvis could not read which)'
const TOOLS = ['Bash', 'PowerShell']
const why = (c: string, opts: Record<string, unknown>) => needsUser('Bash', { command: c }, [], opts)
const ev = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() })

test('a merge on a feature branch names that branch', () => {
  for (const tool of TOOLS) assert.equal(needsUser(tool, { command: 'git merge --ff-only task/x' }, [], { branch: 'feat/y', branchKnown: true }), 'merging into feat/y')
  assert.equal(why('git merge --ff-only task/x', { branch: 'feat/y' }), 'merging into feat/y')
})

test('a merge whose branch could not be read does not say main', () => {
  assert.equal(why('git merge x', { branch: 'main', branchKnown: false }), 'merging into ' + UNREAD)
  assert.equal(why('git merge x', { branch: 'HEAD', branchKnown: true }), 'merging into ' + UNREAD)
  assert.equal(why('cd /c/work/app && git merge x', { branch: 'main', branchKnown: false }), 'merging into ' + UNREAD)
})

test('a merge on main, naming main, or with no branch looked up keeps the old words', () => {
  assert.equal(why('git merge feat/x', { branch: 'main', branchKnown: true }), 'merging into main or master')
  assert.equal(why('git checkout main && git merge feat/x', { branch: 'main', branchKnown: false }), 'merging into main or master')
  assert.equal(why('git merge main', { branch: 'feat/y', branchKnown: true }), 'merging into main or master')
  assert.equal(why('git merge feat/x', {}), 'merging into main or master')
})

test('a branch name is one line and at most 60 characters', () => {
  const long = 'feat/' + 'a'.repeat(100)
  const r = String(why('git merge x', { branch: long, branchKnown: true }))
  assert.equal(r, 'merging into ' + long.slice(0, 60))
  assert.equal(String(why('git merge x', { branch: 'feat/a\nb', branchKnown: true })).includes('\n'), false)
})

test('a cherry-pick or reset whose branch could not be read says so, not main', () => {
  assert.equal(why('git cherry-pick abc123', { branch: 'main', branchKnown: false }), 'cherry-picking onto ' + UNREAD)
  assert.equal(why('cd /c/work/app && git cherry-pick abc123', { branch: 'main', branchKnown: false }), 'cherry-picking onto ' + UNREAD)
  assert.equal(why('git reset --hard HEAD~1', { branch: 'main', branchKnown: false }), 'resetting ' + UNREAD)
  assert.equal(why('git cherry-pick abc123', { branch: 'main', branchKnown: true }), 'moving main without a merge')
  assert.equal(why('git cherry-pick abc123', { branch: 'master' }), 'moving main without a merge')
})

test('a cherry-pick on a feature branch still runs', () => {
  assert.equal(why('git cherry-pick abc123', { branch: 'feat/y', branchKnown: true }), null)
})

test('a rebase names the branch it moves', () => {
  const c = 'git rebase --onto feat/a 4ccfeb9 feat/b'
  assert.equal(why(c, { branch: 'main', branchKnown: false }), 'rebasing feat/b')
  assert.equal(why(c, { branch: 'main', branchKnown: true }), 'rebasing feat/b')
  assert.equal(why(c, { branch: 'feat/y', branchKnown: true }), null)
  assert.equal(why('git rebase origin/x', { branch: 'main', branchKnown: false }), 'rebasing ' + UNREAD)
  assert.equal(why('git rebase origin/x', { branch: 'main', branchKnown: true }), 'moving main without a merge')
})

test('a command that asks whatever branch is checked out keeps the old words', () => {
  assert.equal(why('git rebase origin/x main', { branch: 'feat/y', branchKnown: true }), 'moving main without a merge')
  assert.equal(why('git pull', { branch: 'main', branchKnown: false }), 'moving main without a merge')
  assert.equal(why('git update-ref refs/heads/main abc', { branch: 'feat/y', branchKnown: true }), 'moving main without a merge')
})

test('currentBranch now reads HEAD for a plain merge, and says whether it was read', () => {
  assert.equal(currentBranch(ev('git merge --ff-only task/x'), () => 'feat/y'), 'feat/y')
  assert.deepEqual(readBranch(ev('git merge x'), () => 'feat/y'), { name: 'feat/y', known: true })
  assert.deepEqual(readBranch(ev('git merge x'), () => 'HEAD'), { name: 'HEAD', known: false })
  assert.deepEqual(readBranch(ev('cd /c/work/app && git merge x'), () => 'feat/y'), { name: 'main', known: false })
  assert.deepEqual(readBranch(ev('git merge x'), () => { throw new Error('no repo') }), { name: 'main', known: false })
  assert.deepEqual(readBranch(ev('git status'), () => 'feat/y'), { name: undefined, known: false })
})
