import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { needsUser } from '../hooks/guard.mjs'

const MERGE = /merging into main/
const TOOLS = ['Bash', 'PowerShell']
const asks = (c: string) => {
  for (const tool of TOOLS) assert.match(String(needsUser(tool, { command: c })), MERGE, `${tool}: ${c}`)
}
const runs = (c: string) => {
  for (const tool of TOOLS) assert.equal(needsUser(tool, { command: c }), null, `${tool}: ${c}`)
}

test('the merge that ran unasked with main checked out now asks', () => {
  const incident =
    'cd "D:/Notes/Projects/Demo app" && git merge --no-ff worktree-db-lock ' +
    "-m \"Merge branch 'worktree-db-lock'\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\""
  asks(incident)
  // The same command with the newlines written as backslash-n.
  asks(incident.replace(/\n/g, '\\n'))
})

test('a real git merge asks, whatever branch it names and however it is written', () => {
  for (const c of [
    'git merge worktree-db-lock',
    'cd repo && git merge feature',
    'git merge --no-ff feature',
    'git merge -m "msg" feature',
    'git merge --ff-only worktree-x',
    'git -C repo merge feature',
    'git -c x=y merge feature',
    'git --git-dir=.git merge feature',
    'git --attr-source HEAD merge feature',
    'git status; git merge feature',
    'git fetch && git merge origin/feature',
    'xargs git merge',
    'echo feature | xargs git merge',
    'sh -c "git merge feature"',
    'G=git; $G merge feature',
    'git "merge" feature',
    'git me"rge" feature',
    'git \\merge feature',
    'git merge.exe feature',
    '"C:\\Program Files\\Git\\cmd\\git.exe" merge feature',
    'git 2>/dev/null merge feature',
    'git >/dev/null "merge" feature',
    'git merge --continue',
    'git merge --squash feature',
    'git merge --abort feature',
    'git subtree merge --prefix=x feature',
    'git subtree pull --prefix=x r b',
    'git-merge feature',
    'git merge feature 2>&1 | tail -3',
    // Every case the old rule refused still asks.
    'git merge feature main',
    'git checkout main && git merge feature',
    'git merge-base main main | xargs git merge'
  ]) asks(c)
})

test('a subcommand that is an expansion could be a merge, so it asks (under the push rule, which sees it first)', () => {
  for (const c of ['git $sub feature', 'git (echo merge)', 'git <(echo x) merge feature', 'git ${S} feature'])
    for (const tool of TOOLS) assert.notEqual(needsUser(tool, { command: c }), null, `${tool}: ${c}`)
})

test('commands that only look like a merge run', () => {
  for (const c of [
    'git add src/merge-utils.ts',
    'git diff -- merge/notes.md',
    'git checkout -b feature/merge-fix',
    'git merge-base main HEAD',
    'git mergetool',
    'git merge-file a b c',
    'git merge-tree a b',
    'git branch --merged main',
    'git log --no-merges',
    'git log --merges',
    'git config merge.ff false',
    'git commit -m "Merge the voice fix"',
    'git commit -m "merge"',
    'git merge --abort',
    'git merge --quit',
    'git status 2>/dev/null',
    'git log --oneline > merge.txt'
  ]) runs(c)
})

test('git config taken from the environment also asks (GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG)', () => {
  for (const c of [
    'GIT_CONFIG_GLOBAL=other.cfg git m',
    'export GIT_CONFIG_SYSTEM=other.cfg; git m',
    '$env:GIT_CONFIG_GLOBAL = "other.cfg"',
    'set GIT_CONFIG_SYSTEM=other.cfg',
    'GIT_CONFIG=other.cfg git m',
    'export GIT_CONFIG=other.cfg',
    '$env:GIT_CONFIG = "other.cfg"',
    'setx GIT_CONFIG other.cfg'
  ]) for (const tool of TOOLS) assert.match(String(needsUser(tool, { command: c })), /pushing to a git remote/, `${tool}: ${c}`)
  for (const c of ['git config --global user.name x']) runs(c)
})

// Accepted false refusal: any word named GIT_* asks, even one that is only printed.
test('false refusal: a printed GIT_ word asks', () => {
  assert.notEqual(needsUser('Bash', { command: 'echo GIT_CONFIGURED' }), null)
})
