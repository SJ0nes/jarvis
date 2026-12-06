import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { needsUser, decide, actionKey } from '../hooks/guard.mjs'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LEAD_REFUSAL = /Leads never push: Jarvis's Director pushes\. This was not run and cannot be approved\./
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
const approvalsWith = (keys: string[]) => {
  const f = join(mkdtempSync(join(tmpdir(), 'jarvis-push-')), 'approvals.json')
  writeFileSync(f, JSON.stringify(keys))
  return f
}

test('a lead never pushes: refused outright, with no approval key', () => {
  for (const c of ['git push', 'git push --force origin main', 'git push -f', 'git commit -m x && git push', 'git -C app push origin x']) {
    const d = decide(bash(c), approvalsWith([]), undefined, { lead: 'p1' })
    assert.equal(d.allow, false, c)
    assert.equal(d.key, undefined, c)
    assert.match(d.message, LEAD_REFUSAL, c)
    assert.match(d.message, /ready to push/, c)
  }
})

test('a sub-agent of a lead (same lead env, with an agent id) is refused the same way', () => {
  const d = decide(bash('git push'), approvalsWith([]), undefined, { lead: 'p1', agentId: 'a1' })
  assert.equal(d.allow, false)
  assert.equal(d.key, undefined)
  assert.match(d.message, LEAD_REFUSAL)
})

test('an approval key in the approvals file does not unlock a lead push', () => {
  const c = 'git push origin main'
  const f = approvalsWith([actionKey('Bash', { command: c })])
  const d = decide(bash(c), f, undefined, { lead: 'p1' })
  assert.equal(d.allow, false)
  assert.equal(d.key, undefined)
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).length, 1)
})

test('the Director (no lead) still asks for a push, with a key, and an approval lets it through once', () => {
  const c = 'git push origin main'
  const d = decide(bash(c), approvalsWith([]), undefined, {})
  assert.equal(d.allow, false)
  assert.equal(d.key, actionKey('Bash', { command: c }))
  assert.match(d.message, /approval key/)
  assert.equal(decide(bash(c), approvalsWith([d.key]), undefined, {}).allow, true)
})

test('a lead can still run commands that are not a push', () => {
  assert.equal(decide(bash('git commit -m x'), approvalsWith([]), undefined, { lead: 'p1' }).allow, true)
})

const PUSH = /pushing to a git remote/
const asks = (c: string) => assert.match(String(needsUser('Bash', { command: c })), PUSH, c)
const runs = (c: string) => assert.equal(needsUser('Bash', { command: c }), null, c)

test('a file path that contains "push" is not a git push', () => {
  for (const c of [
    'git add src/app.ts lib/push-sender.ts tests/x.ts',
    'git diff ea8cd8b -- lib/push-sender.ts app/page.tsx',
    'git add lib\\push-sender.ts',
    'git diff -- push/notes.md',
    'git log -- src/push.ts',
    'git checkout -b feature/push-sender',
    'git commit -m "push the button"',
    'git commit -m "Add push sender"',
    'git stash push -u -m x',
    'git status',
    'gh api repos/o/r',
    'gh api -X GET search/issues -f q=x',
    'git -C app diff lib/push-sender.ts'
  ]) runs(c)
})

test('a plain push is still refused, in every place a command can sit', () => {
  for (const c of [
    'git push',
    'git push --force origin main',
    'git push -u origin x',
    'npm test && git push',
    'git add a; git push',
    'git status || git push',
    'echo y | git push origin main',
    'git status\ngit push',
    'git \\\npush',
    'git -C app push',
    'git -C "my dir" "push"',
    'git -c core.x=y push',
    'git --git-dir=.git push'
  ]) asks(c)
})

test('a push hidden behind an alias, xargs, a wrapper shell or a variable is refused', () => {
  for (const c of [
    'git -c alias.p=push p',
    'git -c "alias.p=push" p',
    'git config alias.x "push origin"',
    'echo origin | xargs git push',
    'xargs -I{} git push {}',
    'echo push | xargs git',
    'find . -exec git {} origin \\;',
    'sh -c "git push"',
    "bash -c 'cd x && git push origin main'",
    'cmd /c "git push"',
    'powershell -Command "git push origin"',
    'eval "git push"',
    'G=git; $G push',
    '$GIT push origin',
    '"$G" push',
    '${G} push',
    '$(echo git) push',
    'g="git push"; $g',
    "alias gp='git push'; gp",
    'P=push; git $P origin'
  ]) asks(c)
})

test('a push written with quotes, escapes, another path or another name is refused', () => {
  for (const c of [
    'git "push" origin main',
    "git 'push'",
    'git pu"sh"',
    "git p''ush",
    'git \\push',
    '"C:\\Program Files\\Git\\cmd\\git.exe" push',
    '/usr/bin/git push',
    'git.exe push',
    '$(git --exec-path)/git-push origin',
    'git send-pack origin main',
    'git http-push x',
    'git subtree push --prefix d origin b',
    'git lfs push origin'
  ]) asks(c)
})

test('git runs `git <sub>.exe` as git-<sub>.exe on Windows, and a push-named subcommand can be an alias', () => {
  const forms = ['git push.exe origin main', 'git -C app push.exe --force', 'git http-push.exe x', 'git send-pack.exe origin main', 'git push-all', 'git push-f']
  for (const c of forms) {
    asks(c)
    const why = needsUser('PowerShell', { command: c })
    assert.match(String(why), PUSH, `PowerShell: ${c}`)
  }
  for (const c of ['git add push-sender.ts', 'git add lib/push-sender.ts']) {
    runs(c)
    assert.equal(needsUser('PowerShell', { command: c }), null, `PowerShell: ${c}`)
  }
})

const asksIn = (tool: string, c: string) => assert.match(String(needsUser(tool, { command: c })), PUSH, `${tool}: ${c}`)
const runsIn = (tool: string, c: string) => assert.equal(needsUser(tool, { command: c }), null, `${tool}: ${c}`)

test('a redirection does not split the command or hide a quoted push', () => {
  for (const c of [
    'git >/dev/null "push" origin main',
    'git 2>&1 pu"sh"',
    'git 2>/dev/null "push"',
    'git <in.txt "push"',
    'git &>log push',
    'git >>log.txt "push"',
    'git 2>&1 -C app "push"',
    'git <<<x "push"',
    'git <<EOF "push"\nEOF',
    'git <(echo push)',
    'git <(echo x)',
    'git >(cat) "push"',
    'git (echo push)',
    'git (echo x)',
    'git push 2>/dev/null',
    'git push origin main >log 2>&1',
    'cmd >x git push',
    'git status >x push',
    'git 2>&1 push',
    'git push &>log',
    'git push <in.txt'
  ]) for (const tool of ['Bash', 'PowerShell']) asksIn(tool, c)
})

test('a redirection on an ordinary command still runs', () => {
  for (const c of [
    'git status 2>/dev/null',
    'git log --oneline > out.txt',
    'git diff 2>&1 | head',
    'npm test > log.txt 2>&1',
    'git add lib/push-sender.ts 2>/dev/null',
    '(cd app && git status)',
    'git status &>log',
    'git diff <in.txt',
    'git log -n (1+1)'
  ]) for (const tool of ['Bash', 'PowerShell']) runsIn(tool, c)
})

test('git config smuggled in through the environment or --config-env is refused', () => {
  for (const c of [
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p',
    'git --config-env=alias.p=V p',
    'git --config-env alias.p=V p',
    'export GIT_CONFIG_PARAMETERS="\'alias.p=push\'"; git p',
    '$env:GIT_CONFIG_COUNT=1',
    '$env:git_config_key_0 = "alias.p"',
    'set GIT_CONFIG_VALUE_0=push',
    'setx GIT_CONFIG_PARAMETERS x',
    'git -c x.alias.p=push p',
    'FOO=alias.p=push git p'
  ]) for (const tool of ['Bash', 'PowerShell']) asksIn(tool, c)
})

test('GitHub CLI calls that change a remote are refused', () => {
  for (const c of [
    'gh repo sync',
    'gh api repos/o/r/git/refs -X POST -f ref=x',
    'gh api --method POST repos/o/r/git/refs',
    'gh api repos/o/r/git/refs -f ref=refs/heads/x'
  ]) asks(c)
  // These are refused by the GitHub CLI rule, not the push rule.
  for (const c of ['gh repo create x --push', 'gh pr create --fill']) assert.match(String(needsUser('Bash', { command: c })), /GitHub CLI change/, c)
})
