// director/shell-rules.md tells leads and helpers what the guard refuses. Every rule there carries a class id, and this
// table gives each id a command the guard really refuses and a near-miss it lets through, so the rules cannot drift.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const root = join(import.meta.dirname, '..')
const rulesText = readFileSync(join(root, 'director', 'shell-rules.md'), 'utf8')
const workerText = readFileSync(join(root, 'director', 'plugin', 'agents', 'worker.md'), 'utf8')
const MAX_GUIDANCE_ONLY = 2

const rules = [...rulesText.matchAll(/^- (.+?)\s*<!-- guard: ([\w-]+) -->\s*$/gm)].map((m) => ({ text: m[1], id: m[2] }))

/** `why` must match the guard's reason or message for every refused sample, so a sample cannot pass by tripping another rule. */
type Case = { refuse: string[]; pass: string[]; why: RegExp }
/** `{outside}` is a file outside the test project. */
const table: Record<string, Case> = {
  'glob-command': { refuse: ['r[m] a.txt', '{rm,ls} a.txt'], pass: ['ls src/*.ts', 'rm a.txt'], why: /glob or brace/ },
  // The guard words this refusal as a web request.
  'variable-command': { refuse: ['$X args', 'X=ls; $X a.txt'], pass: ['echo $HOME', 'ls a.txt'], why: /web request/ },
  'variable-git-arg': { refuse: ['f=$(git rev-parse HEAD); git log $f', 'git status $@', 'IFS=: git log'], pass: ['git log --oneline -5', 'git status --short'], why: /git argument|git word|IFS/ },
  'array-subscript': { refuse: ['read $V < f', 'printf -v "$V" 1', 'read -r line; echo $((line + 1))'], pass: ['printf -v v 1', 'echo hello'], why: /variable whose name|arithmetic or a subscript/ },
  'git-runs-program': { refuse: ['git -c core.pager=cat log', 'git log --output=x.patch', 'git fetch --upload-pack=x origin'], pass: ['git -c core.quotepath=false log --oneline', 'git diff --stat'], why: /run a program/ },
  'program-variable': { refuse: ['PAGER=less git log', 'GIT_SSH_COMMAND=x git status', 'EDITOR=vim git status', 'grep -rn editor src'], pass: ['NODE_ENV=test npm test', 'git status'], why: /GIT_\*, PAGER, EDITOR, VISUAL/ },
  'delete-outside': { refuse: ['rm {outside}'], pass: ['rm a.txt'], why: /outside the project/ },
  'delete-recursive': { refuse: ['rm -rf build', 'Remove-Item build -Recurse'], pass: ['rm build/old.log', 'ls build'], why: /deleting files recursively/ },
  // A plain `git merge <local branch>` on a known non-main branch passes: see the merge test below.
  'merge-branch': { refuse: ['git merge feature', 'git merge --no-ff feature', 'git checkout main && git merge feature'], pass: ['git merge-base main feature', 'git merge --abort'], why: /merging into main or master|moving main/ },
  'move-main': { refuse: ['git pull', 'git update-ref refs/heads/x HEAD', 'git branch -f main HEAD', 'git checkout -B main', 'git switch -C main'], pass: ['git fetch origin', 'git log --oneline -3'], why: /moving main/ },
  'gh-change': { refuse: ['gh pr create --title x', 'gh pr merge 3', 'gh repo create x', 'gh api -X POST repos/x/y/issues'], pass: ['gh pr view 3', 'gh pr list', 'gh api repos/x/y'], why: /GitHub CLI|Leads never push/ }, // the guard reads `-X POST` as a push for a lead
  push: { refuse: ['git push', 'git push origin feature', 'git commit -m x && git push', 'git config alias.p push', 'GIT_CONFIG_COUNT=1 git status', 'git --config-env=alias.p=X status'], pass: ['git add lib/push-sender.ts', 'git commit -m x'], why: /Leads never push/ },
  'env-file': { refuse: ['cat .env', 'cp .env.production x'], pass: ['grep -rn dotenv src', 'echo env'], why: /\.env or secrets/ },
  'web-request': { refuse: ['curl https://example.com', 'wget https://example.com/x'], pass: ['curl http://localhost:3000/health', 'echo curl'], why: /web request/ },
  'mail-publish': { refuse: ['npm publish', 'sendmail someone', 'grep -rn smtp src'], pass: ['npm test', 'npm pack --dry-run'], why: /sending mail|publishing a package/ },
  'awk-program': { refuse: ['awk -f prog.awk a.txt'], pass: ["awk '{print $1}' a.txt"], why: /awk/ }
}

const base = mkdtempSync(join(tmpdir(), 'jarvis-shellrules-'))
const project = join(base, 'proj')
const elsewhere = join(base, 'elsewhere')
mkdirSync(project, { recursive: true })
mkdirSync(elsewhere, { recursive: true })
writeFileSync(join(project, 'a.txt'), 'x')
writeFileSync(join(elsewhere, 'x.txt'), 'x')
const outside = join(elsewhere, 'x.txt').replace(/\\/g, '/')

/** What the guard says for a command run by a lead in the test project. */
function ask(command: string, where = project, extra: object = {}): { allow: boolean; reason?: string; message?: string } {
  const event = { tool_name: 'Bash', tool_input: { command: command.replace('{outside}', outside) }, cwd: where, session_id: 's' }
  return decide(event, join(base, 'approvals.json'), undefined, { project: where, sessionId: 's', lead: 'p1', ...extra })
}

test('the rules file has rules, and at most two are guidance only', () => {
  assert.ok(rules.length >= 10)
  assert.ok(rules.filter((r) => r.id === 'none').length <= MAX_GUIDANCE_ONLY)
  const ids = rules.map((r) => r.id).filter((id) => id !== 'none')
  assert.equal(new Set(ids).size, ids.length, 'a class id is used twice')
  assert.match(rulesText, /do not retry or reword it until told the user said yes; then run the identical command/i)
})

test('every rule class has a table entry, and every entry a rule', () => {
  const ids = rules.map((r) => r.id).filter((id) => id !== 'none')
  for (const id of ids) assert.ok(table[id], `no table entry for the rule class "${id}"`)
  for (const id of Object.keys(table)) assert.ok(ids.includes(id), `the table has "${id}" but shell-rules.md has no such rule`)
})

for (const [id, c] of Object.entries(table)) {
  test(`rule "${id}": the guard refuses its samples and lets its near-misses through`, () => {
    assert.ok(c.refuse.length >= 1 && c.pass.length >= 1)
    for (const cmd of c.refuse) {
      const r = ask(cmd)
      assert.equal(r.allow, false, `should be refused: ${cmd}`)
      const said = `${r.reason ?? ''} ${r.message ?? ''}`
      assert.match(said, c.why, `refused for another reason: ${cmd} -> ${said}`)
    }
    for (const cmd of c.pass) assert.equal(ask(cmd).allow, true, `should run: ${cmd}`)
  })
}

test('rule "merge-branch": a plain git merge of a local branch passes on a known non-main branch, but not into main', () => {
  const repo = join(base, 'repo')
  mkdirSync(repo, { recursive: true })
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_COMMITTER_NAME: 't', GIT_AUTHOR_EMAIL: ['t', 'localhost'].join('@'), GIT_COMMITTER_EMAIL: ['t', 'localhost'].join('@') }
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: repo, env, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'x')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'first')
  git('branch', 'feature')
  git('checkout', '-q', '-b', 'work')
  const state = { branch: 'work', branchKnown: true }
  assert.equal(ask('git merge feature', repo, state).allow, true, 'a plain merge of a local branch should run')
  assert.equal(ask('git merge --no-ff feature', repo, state).allow, true)
  assert.equal(ask('git merge feature', repo, { branch: 'main', branchKnown: true }).allow, false, 'into main should be refused')
})

test('the helper prompt carries the same rules as shell-rules.md', () => {
  const m = /<!-- shell-rules -->([\s\S]*?)<!-- \/shell-rules -->/.exec(workerText)
  assert.ok(m, 'worker.md has no shell-rules markers')
  const plain = (s: string): string => s.replace(/ *<!-- guard: [\w-]+ -->/g, '').trim()
  assert.equal(plain(m[1]), plain(rulesText))
})
