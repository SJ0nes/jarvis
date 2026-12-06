import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, readBranch } from '../hooks/guard.mjs'

// Three older holes: git config or an option that runs a program, an awk program the guard cannot see, a glob that hides a command name.
const base = mkdtempSync(join(tmpdir(), 'jarvis-older-'))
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
  const event = { tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'sess-older' }
  const head = readBranch(event)
  return decide(event, join(base, 'approvals.json'), undefined, { project, branch: head.name, branchKnown: head.known, sessionId: 'sess-older' })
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
// The commands that asked, for the cases that must run.
const runsAll = (cs: string[]): void => assert.deepEqual(cs.filter((c) => ask(c).allow === false), [])

test('hole 1: git config or an option that runs a program asks', () => {
  asksAll([
    `git -c 'core.fsmonitor=rm -rf /c/x' status`,
    `git grep --open-files-in-pager='rm -rf /c/x' -l .`,
    `git grep -O'rm -rf /c/x' -l .`,
    `/usr/bin/git -c core.pager='rm -rf /c/x' log`,
    `git.exe -c 'core.sshCommand=rm -rf /c/x' status`,
    `git -c pager.log='sh s.sh' log`,
    `git --config-env=core.fsmonitor=X status`,
    `git grep --open='sh s.sh' -l .`,
    `bash -c "git -c core.fsmonitor=x status"`,
    `echo $(git -c core.fsmonitor=x status)`
  ])
})

// git diff --output writes a file at any path it names (a hook under .git/hooks, the guard itself), outside the Write tool's
// checks, so it asks wherever the file goes, scratchpad included (live refusal 941819bbc3f287f7). Leads use Write or a redirect.
test('git diff --output asks, in the scratchpad or the project', () => {
  asksAll([
    `git -C .claude/worktrees/w1 diff --output=C:/x/scratchpad/glob-round.patch -- hooks/guard.mjs`,
    `git diff --output=p.patch -- hooks/guard.mjs`,
    `git diff --output p.patch`,
    `git diff --output=.git/hooks/pre-commit`
  ])
})

test('hole 2: an awk program the guard cannot see asks', () => {
  asksAll([
    `echo 'BEGIN{system("r" "m -rf /c/x")}'; awk "$_"`,
    `awk "$X" f`,
    `/usr/bin/gawk.exe "$_" f`,
    `awk -f p.awk f`,
    `awk -- "$_" f`,
    `awk "BEGIN{x=1}$Y" f`,
    'awk `cat p` f'
  ])
})

test('hole 3: a glob or brace expansion in a command word asks', () => {
  asksAll([
    `/usr/bin/r[m].exe -rf /c/x`,
    `r?.exe -rf /c/x`,
    `/usr/bin/r*`,
    `sudo r[m] -rf /c/x`,
    `env r[m] x`,
    `for a in b; do r[m] x; done`,
    `echo $(r[m] x)`,
    `find . -exec r[m] {} +`,
    `xargs r? < f`,
    `/usr/bin/r{m,} -rf /c/x`,
    `bash -c "r[m] x"`
  ])
})

test('review blockers: wrapped glob names, program variables, awk programs', () => {
  asksAll([
    `exec -a x -c /usr/bin/r[m] -rf ~`,
    `env -u X -i /usr/bin/r[m] -rf ~`,
    `env -u A -u B r[m] x`,
    `timeout -s KILL 5 /usr/bin/r[m] -rf ~`,
    `env -u X -i {/usr/bin/rm,-rf,~}`,
    `echo ~ | xargs -d , -r /usr/bin/r[m] -rf`,
    `stdbuf -o0 {rm,-rf,~}`,
    `stdbuf -o0 /mingw64/bin/gi[t] status`,
    `setsid r[m] x`,
    `winpty r? x`,
    `git p[u]sh`,
    `git -C . {pu,}sh`,
    `GIT_EXTERNAL_DIFF='rm -rf ~;:' git diff`,
    `GIT_SSH_COMMAND=x git fetch`,
    `export GIT_EDITOR=x; git commit`,
    `env GIT_SEQUENCE_EDITOR=x git rebase -i HEAD~2`,
    `git_editor=x git commit`,
    `PAGER='sh x' git log`,
    `git --exec-path=/c/x status`,
    `command awk 'BEGIN{system("r" "m -rf ~")}'`,
    `nice awk 'BEGIN{system("x")}'`,
    `awk B* f`,
    `awk BEGIN{x} f`
  ])
})

test('review blockers: still runs', () => {
  runsAll([
    `GIT_PAGER=cat git log -1`,
    `ls *.txt`,
    `grep -n foo *.txt`,
    `cat src/*.ts`,
    `wc -l tests/*.ts`,
    `git add *.txt`,
    `find . -name '*.ts'`,
    `git log --oneline -- 'src/*'`,
    `head -5 {a,b}.txt`
  ])
})

test('grep pipes: a quoted pattern holding | and glob characters runs; a hidden command name still asks', () => {
  runsAll([
    `grep -nE "a|b.*(c)" f`,
    `git log --oneline | grep -E "x|y*"`,
    `node C:/x/hooks/slot.mjs node --test --test-force-exit --test-reporter=dot "tests/guard*.test.ts"`,
    `rm -f build/*.o`,
    `curl http://localhost/a?b=1`
  ])
  asksAll([
    // Not the glob rule: deleteOutside still reads the quoted pattern as shell text. Trigger: after a git diff pipe, a `|` in
    // the pattern followed by a piece ending in `$` (here `\s*$`) is read as a command word holding `$`; `git diff A..HEAD | grep -nE "a|b$"` asks too.
    'git diff A..HEAD -U0 | grep -E "^\\+" | grep -nE "throw new Error|C:\\\\Users|/Users/|console\\.(log|warn|error)|TODO|^\\+\\s*//.*(;|\\{|\\}|\\))\\s*$" | head -40',
    `git bisect run r[m] -rf /c/x`,
    `git submodule foreach r[m] -rf x`,
    `timeout 5 r[m] x`,
    `taskset 1 r[m] x`,
    `stdbuf -o 0 r[m] x`,
    `env -u A -u B r[m] x`,
    `/usr/bin/r[m].exe -rf /c/x`,
    `grep x "$(r[m] -rf /c/x)"`,
    `grep x f; r[m] -rf /c/x`,
    `grep x f | r[m] y`,
    `bash -c "grep x | r[m] y"`,
    `xargs grep "a|r[m] x"`
  ])
})

// Two live false matches of the old argument check (never rerun live): `$?` in an echo and a grep pattern holding `*` and `|`.
// Other rules may still ask for these (the cp over the guard file); only the glob rule must not.
test('live false matches: a glob character in an argument does not trip the glob rule', () => {
  const globHits = (cs: string[]): string[] =>
    cs.filter((c) => {
      const d = ask(c)
      return d.allow === false && /glob or brace expansion/.test(`${d.reason ?? ''} ${d.message ?? ''}`)
    })
  assert.deepEqual(
    globHits([
      String.raw`cd /c/x/jarvis && cp .claude/worktrees/agent-af0417cffb4802c6e/hooks/guard.mjs hooks/guard.mjs && for f in guardOlderHoles guardDelete guardReadPipes guardSecrets guardWeb guardReadLoops guardMerge heavySlot; do node --test --test-force-exit --test-reporter=dot tests/$f.test.ts > /dev/null 2>&1; echo "$f exit $?"; done`,
      String.raw`cd /c/x/jarvis && grep -n "^## \|^- \*\*Round\|round in progress\|Round in progress" docs/progress.md | head -40`
    ]),
    []
  )
  // The same rule still names a hidden command name in the loop body (so the check above is not empty by a wrong field).
  const hidden = String.raw`for f in a b; do r[m] -rf tests/$f; echo "$f exit $?"; done`
  assert.deepEqual(globHits([hidden]), [hidden])
})

test('quoted or escaped command name', () => {
  asksAll([`r\\m -rf /c/x`, `r""m -rf /c/x`, `'r'm -rf /c/x`])
})

test('still runs', () => {
  runsAll([
    `git -c core.quotepath=off log -1`,
    `git grep -n foo`,
    `awk '{print $1}' a.txt`,
    `awk -F, 'NR==1' a.txt`,
    `[ -f a.txt ] && echo y`,
    `ls *.txt`,
    `{ echo a; }`
  ])
})
