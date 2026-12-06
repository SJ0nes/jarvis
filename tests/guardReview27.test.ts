import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, needsUser } from '../hooks/guard.mjs'

const askedFor = (c: string, why: RegExp) => assert.match(String(needsUser('Bash', { command: c })), why, c)
const PUSH = /pushing to a git remote/
const MERGE = /moving main without a merge/
const approvals = join(mkdtempSync(join(tmpdir(), 'jarvis-rv27-')), 'approvals.json')
const leadRefused = (c: string) => {
  const d = decide({ tool_name: 'Bash', tool_input: { command: c } }, approvals, undefined, { lead: true })
  assert.equal(d.allow, false, c)
}

test('B1: printf -v and a command word that is a variable do not make words data', () => {
  askedFor(`printf -v c 'git push'; $c`, PUSH)
  askedFor(`printf -v c 'git pull'; $c`, MERGE)
  askedFor(`printf -v x '%s' '$(git push)'; echo \${x@P}`, PUSH)
  for (const c of [`printf -v c 'git push'; $c`, `printf -v c 'git pull'; $c`, `printf -v x '%s' '$(git push)'; echo \${x@P}`]) leadRefused(c)
})

test('B2: a -C value cannot run across a semicolon', () => {
  askedFor('git -C .;git${IFS}push;: log', PUSH)
  leadRefused('git -C .;git${IFS}push;: log')
})

test('B3: git grep -O runs a program, so it is not read-only', () => {
  askedFor('git grep -Ogit\\ push\\ origin\\ HEAD\\ \\# x', PUSH)
  leadRefused('git grep -Ogit\\ push\\ origin\\ HEAD\\ \\# x')
})

test('B4: a write into .git or a git config file is never data', () => {
  askedFor(`printf '[core]\\n\\tpager = git push origin HEAD\\n' >> .git/config; git log -1`, PUSH)
  askedFor(`cat >> .git/config <<'EOF'\n[core]\n\tpager = git push origin HEAD\nEOF\ngit log -1`, PUSH)
  leadRefused(`printf '[core]\\n\\tpager = git push origin HEAD\\n' >> .git/config; git log -1`)
  leadRefused(`cat >> .git/config <<'EOF'\n[core]\n\tpager = git push origin HEAD\nEOF\ngit log -1`)
})

test('R1: a write to a config file outside .git is not data', () => {
  askedFor(`printf '[core]\\n\\tfsmonitor = git push --all #\\n' > /c/Users/u/.config/git/config; git status`, PUSH)
  askedFor(`printf '[core]\\n\\tfsmonitor = git push --all #\\n' > d/config; git --git-dir=d status`, PUSH)
  leadRefused(`printf '[core]\\n\\tfsmonitor = git push --all #\\n' > /c/Users/u/.config/git/config; git status`)
})

test('R2: a quoted or spliced target is not data', () => {
  askedFor(`printf '[core]\\n\\tfsmonitor = git push --all #\\n' > .git"/"config; git status`, PUSH)
  askedFor(`printf '[core]\\n\\tfsmonitor = git push --all #\\n' >"".git/config; git status`, PUSH)
})

test('R3: a unique prefix of a running long option counts as it', () => {
  askedFor(`git grep --open='git push;:' foo`, PUSH)
  askedFor(`git grep --ext='git push;:' foo`, PUSH)
  leadRefused(`git grep --open='git push;:' foo`)
})

test('R4: rg --pre and other running options keep a later segment from being data', () => {
  askedFor(`echo 'git push' > f.txt; rg --pre sh . f.txt`, PUSH)
  askedFor(`echo 'git push' > f.txt; rg --pre=sh . f.txt`, PUSH)
  askedFor(`echo 'git push' > f.txt; find . -exec sh f.txt ;`, PUSH)
  askedFor(`echo 'git push' > f.txt; sort --compress-program=sh f.txt`, PUSH)
  leadRefused(`echo 'git push' > f; rg --pre sh . f`)
})

test('a source file written by heredoc and then run, or a package.json, is not data', () => {
  askedFor(`cat > a.test.ts <<'EOF'\ngit push\nEOF\nnode a.test.ts`, PUSH)
  askedFor(`cat > a.test.ts <<'EOF'\ngit push\nEOF\nnpm test`, PUSH)
})

test('R5: quoted words are data only when the segment has no write redirect of any kind', () => {
  for (const r of ['>&run.sh', '&>run.sh', '&> run.sh', '>& run.sh', '1<>run.sh', '>|run.sh', '> run.sh']) {
    const c = `echo "git push origin main" ${r}; sh run.sh`
    askedFor(c, PUSH)
    leadRefused(c)
  }
  for (const c of ['echo "git push"', 'echo "x" >&2', 'echo "git push" 2>&1', 'echo "git push" 1>&2']) assert.equal(needsUser('Bash', { command: c }), null, c)
})

test('R5b: a redirect on the shell or a group does not leave quoted words as data', () => {
  for (const c of [
    'exec >run.sh; echo "git push origin main"; sh run.sh',
    'exec 3>run.sh; echo "git push origin main" >&3; sh run.sh',
    '{ echo "git push origin main"; } >run.sh; sh run.sh',
    '( echo "git push origin main" ) >run.sh; sh run.sh',
    'for i in 1; do echo "git push origin main"; done >run.sh; sh run.sh',
    'sh <(echo "git push origin main")',
    'bash < <(echo "git push origin main")',
  ]) {
    askedFor(c, PUSH)
    leadRefused(c)
  }
  for (const c of ['echo "git push"', 'echo "x" >&2', 'git log -S push 2>&1 | head', 'git log -S push 2>/dev/null']) assert.equal(needsUser('Bash', { command: c }), null, c)
})

test('R5c: a rebound command name or a leading assignment keeps quoted words from being data', () => {
  for (const c of [
    'hash -p /bin/sh grep; grep -c "git push origin main"',
    'enable -n echo; echo "git push origin main"',
    'PATH=/tmp/x grep "git push origin main" notes.md',
    'alias grep=sh; grep "git push origin main"',
  ]) {
    askedFor(c, PUSH)
    leadRefused(c)
  }
  for (const c of ['grep -n "git push" docs/notes.md', 'echo "git push"']) assert.equal(needsUser('Bash', { command: c }), null, c)
})

test('R5d: an option not exactly known before the pattern may take a file, so nothing is skipped', () => {
  for (const c of ['grep --file .env x', 'grep --fil .env x', 'grep --file=.env x', 'cat <.env', 'echo KEY=1 >.env', 'grep -r KEY --include=.env .']) {
    assert.notEqual(needsUser('Bash', { command: c }), null, c)
    leadRefused(c)
  }
  for (const c of ['grep -rn "process.env" src', 'grep --color=auto "process.env" src']) assert.equal(needsUser('Bash', { command: c }), null, c)
})

test('R5e: a function named like a data command is not trusted', () => {
  for (const c of [
    'grep() { sh -c "$1"; }; grep "git push origin main"',
    'grep () { sh -c "$1"; }; grep "git push origin main"',
    'grep() ( sh -c "$1" ); grep "git push origin main"',
    'grep() if true; then sh -c "$1"; fi; grep "git push origin main"',
    'function grep { sh -c "$1"; }; grep "git push origin main"',
  ]) {
    assert.notEqual(needsUser('Bash', { command: c }), null, c)
    leadRefused(c)
  }
})

test('R6: a digit before -O does not hide the pager', () => {
  askedFor('git grep -5Ogit\\ push\\ origin\\ main\\; -e TODO', PUSH)
  leadRefused('git grep -5Ogit\\ push\\ origin\\ main\\; -e TODO')
})

test('R7: a heredoc written into .claude/hooks is refused, and the message says to use Edit or Write', () => {
  const c = `cd .claude/hooks && cat > check_secrets.py <<'EOF'\ngit push\nEOF`
  askedFor(c, PUSH)
  leadRefused(c)
  const d = decide({ tool_name: 'Bash', tool_input: { command: `cat > docs/notes.md <<'EOF'\ngit push\nEOF` } }, approvals, undefined, {})
  assert.equal(d.allow, false)
  assert.match(String(d.message), /matched: `/)
  assert.match(String(d.message), /Edit or Write tool/)
  const e = decide({ tool_name: 'Bash', tool_input: { command: `echo "- ready: git push origin feat/x" >> docs/progress.md` } }, approvals, undefined, {})
  assert.equal(e.allow, false)
  assert.match(String(e.message), /matched: `[^`]*git push origin feat\/x/)
  assert.match(String(e.message), /Edit or Write tool/)
})

test('F6: a -c value that can run a program is scanned as a command', () => {
  askedFor('git -c "core.pager=git push" log', PUSH)
  askedFor(`git -c alias.l='!git push' l`, PUSH)
})
