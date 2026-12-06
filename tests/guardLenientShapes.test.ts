import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, readBranch } from '../hooks/guard.mjs'

// The lenient "read-only" reading of printed text applies to a short stated list of shapes only; every other shape asks.
// Each test is one review blocker, with a second case that has no `$` in the payload and no word `rm`.
const base = mkdtempSync(join(tmpdir(), 'jarvis-lenient-'))
const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
const globalFile = join(base, 'gitconfig')
writeFileSync(globalFile, '')
process.env.GIT_CONFIG_GLOBAL = globalFile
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

const project = join(base, 'proj')
mkdirSync(project, { recursive: true })
git(base, 'init', '-q', '-b', 'main', project)
writeFileSync(join(project, 'a.txt'), 'a')
git(project, 'add', 'a.txt')
git(project, 'commit', '-q', '-m', 'root')
git(project, 'checkout', '-q', '-b', 'feature-a')
git(project, 'branch', 'feat/other')
appendFileSync(join(project, '.git', 'info', 'exclude'), '.claude/\n')
const wt = join(project, '.claude', 'worktrees', 'w1')
git(project, 'worktree', 'add', '-q', '-b', 'wt-branch', wt, 'feature-a')

function ask(command: string, cwd = wt): { allow: boolean; key?: string; reason?: string; message?: string } {
  const event = { tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'sess-lenient' }
  const head = readBranch(event)
  return decide(event, join(base, 'approvals.json'), undefined, { project, branch: head.name, branchKnown: head.known, sessionId: 'sess-lenient' })
}
// Collects every command that did not ask, so one run shows them all.
const asksAll = (cs: string[]): void =>
  assert.deepEqual(
    cs.filter((c) => {
      const d = ask(c)
      return d.allow !== false || !/^[0-9a-f]{16}$/.test(String(d.key))
    }),
    []
  )

const data = `R=rm; echo 'a[\\$($R -rf /c/x)]' | `

test('B1: arithmetic or a subscript on piped data asks', () => {
  asksAll([
    `${data}while read v; do echo $[v]; done`,
    `${data}while read v; do echo "\${a[v]}"; done`,
    `${data}while read v; do echo "\${v:v}"; done`,
    ': $[$(printf HOM)E=7]; git rebase feat/other',
    // No `$` in the payload and no word rm.
    `git branch | while read v; do echo $[v]; done`,
    `git branch | while read v; do echo "\${a[v]}"; done`,
    `git branch | while read v; do echo "\${v:v}"; done`,
    `git branch | while read v; do echo $((v)); done`,
    `git branch | while read v; do [[ $v == x ]]; done`
  ])
})

test('B2: a setter behind a prefix, or a declare with a name from data, asks', () => {
  const pre = 'read -r v < f; '
  asksAll([
    `${pre}IFS= printf -v "$v" 1`,
    `${pre}builtin printf -v "$v" 1`,
    `${pre}command printf -v "$v" 1`,
    `${pre}time printf -v "$v" 1`,
    `${pre}declare -n r="$v"`,
    `${pre}declare -i x="$v"`,
    `${pre}declare "a$v=1"`,
    `${pre}declare a[$v]=1`,
    // No `$` in the payload and no word rm.
    'read -r v < f; IFS= read "$v"',
    'IFS= printf -v "$V" 1',
    'declare -n r="$V"'
  ])
})

test('B3: a bare variable as a git option asks', () => {
  asksAll([
    `printf '%s\\n' '--no-commit-header --output=s.sh --format=rm%x20-rf%x20/c/x' | while read b; do echo "$(git rev-list --max-count=1 $b HEAD)"; done`,
    // No `$` in the payload and no word rm: b is data from git branch.
    'git branch | while read b; do echo "$(git rev-list --max-count=1 $b HEAD)"; done'
  ])
})

test('B5: no variable, substitution or expansion reaches a git argument or option', () => {
  asksAll([
    "echo ' -c core.fsmonitor=rm${IFS}-rf${IFS}/c/x status'; git -C .$_ status",
    "echo ' log --output=/c/x/s.sh'; git -C .$_ log",
    'git log -1 {--output=s.sh,--format=rm%x20-rf%x20/c/x}',
    'git log -1 x{,--output=s.sh}',
    "git log -1 x$(echo ' --output=s.sh')",
    'git log -1 "x$(echo --output=s.sh)"',
    'read -r h < f; git show x$h',
    'git show x$1',
    'git log $@'
  ])
})

test('B6: IFS as a loop variable, braced special parameters and a substitution assigned to a name ask', () => {
  asksAll([
    'for IFS in Q; do for a in Q--output; do for b in Q--format; do git log -1 HEAD$a=s.sh HEAD$b=rm%x20-rf%x20/c/x; done; done; done',
    'for IFS in Q; do for a in Q-cQcore.fsmonitor; do git -C .$a=/c/x/s.sh status; done; done',
    'IFS=Q; for a in Q--output; do git log -1 HEAD$a=s.sh; done',
    "echo ' log --output=s.sh'; git -C .${_} log",
    'git log ${@}',
    'git show x${1}',
    "x=$(echo ' --output=s.sh'); git log -1 $x"
  ])
})

test('B7: IFS set through a quoted or escaped name asks', () => {
  asksAll([
    'declare I""FS=Q; for a in Q--output; do git log -1 HEAD$a=s.sh; done',
    "printf -v I''FS Q; for a in Q--output; do git log -1 HEAD$a=s.sh; done",
    'export I\\FS=Q; for a in Q--output; do git log -1 HEAD$a=s.sh; done'
  ])
})

test('B4: /dev/null followed by a quoted path asks', () => {
  asksAll([
    `R=rm; printf "$R -rf /c/x" >/dev/null'/../../c/proj/s.sh'`,
    `R=rm; printf "$R -rf /c/x" >/dev/null'.sh'`,
    // No `$` in the payload and no word rm.
    `echo hi >/dev/null'/../x.txt'`,
    `echo hi >/dev/null'.sh'`
  ])
})
