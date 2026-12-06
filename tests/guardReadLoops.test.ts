import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

// Read-only loops and git reads that the guard refused as "deleting files outside the project". Each must run; the
// same shapes with a writing body or a writing git subcommand must still ask.
const posix = (p: string): string => p.replace(/\\/g, '/')
const base = mkdtempSync(join(tmpdir(), 'jarvis-loops-'))
const project = join(base, 'proj')
const worktree = join(project, '.claude', 'worktrees', 'slice-02')
const other = posix(join(base, 'other-repo'))
const outside = posix(join(base, 'elsewhere', 'out.txt'))
mkdirSync(worktree, { recursive: true })
mkdirSync(join(base, 'other-repo'), { recursive: true })
mkdirSync(join(base, 'elsewhere'), { recursive: true })
writeFileSync(join(base, 'approvals.json'), '[]')

function run(command: string, cwd = project): { allow: boolean; key?: string; reason?: string; message?: string } {
  const event = { tool_name: 'Bash', tool_input: { command }, cwd, session_id: 'sess-loops' }
  return decide(event, join(base, 'approvals.json'), undefined, { project, sessionId: 'sess-loops' })
}
function runs(command: string, cwd = project): void {
  const d = run(command, cwd)
  assert.equal(d.allow, true, `${command}\n${d.reason ?? ''} ${d.message ?? ''}`)
}
function asks(command: string, cwd = project): void {
  const d = run(command, cwd)
  assert.equal(d.allow, false, command)
  assert.match(String(d.key), /^[0-9a-f]{16}$/, command)
}

const RUNS: Record<string, string> = {
  'a: loop of rev-list counts': `for b in main wip/one fix/two; do echo "== $b: ahead $(git rev-list --count origin/main..$b), not on main $(git rev-list --count main..$b)"; done; echo "--- log"; git log --oneline origin/main..main; for w in one two; do echo "$w: $(git -C ${other}/$w status --short | wc -l) changed"; done`,
  'b2: pnpm typecheck piped to tail, joined to git grep -c': `pnpm typecheck 2>&1 | tail -15 && git -C ${other} grep -c needle c2a4258 -- src`,
  'c: ls-tree piped to grep': `git -C ${other} ls-tree -r --name-only c2a4258 | grep -i -E "fixture|packages/shared/src/(payoff|types)\\.ts|\\.json$"`,
}
for (const [name, c] of Object.entries(RUNS)) test(`a read-only loop or git read runs without asking (${name})`, () => runs(c, project))

// A false refusal on purpose: a quoted regex holding `|` is read as a command text, and its `*` is then a glob in a command word.
test('b: typecheck and lint piped to tail, then git grep -c with a quoted regex holding | and * asks', () => {
  asks(`pnpm --filter @scope/shared typecheck 2>&1 | tail -15 && pnpm --filter @scope/shared lint 2>&1 | tail -30 && git -C ${other} grep -c "^\\s*\\(it\\|test\\)(" c2a4258 -- packages/shared | awk -F: '{s+=$NF} END{print s}'`)
})

// A false refusal on purpose: a `NAME=$(` inside the text counts as reading data, so a loop variable in a git word asks.
test('a loop whose echo text assigns from a substitution and uses a variable in a git word asks', () => {
  asks(`cd ${posix(worktree)} && for f in payoff strategy-math types; do echo "$f old=$(git -C ${other} rev-parse c2a4258:packages/shared/src/$f.ts) new=$(git hash-object packages/shared/src/$f.ts)"; done`, posix(worktree))
  asks(`for p in one two three; do echo "$p: $(git -C ${other}/$p remote 2>&1 | tr '\\n' ' ') head=$(git -C ${other}/$p symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>&1)"; done`)
})

test('the same loop with a writing body still asks', () => {
  for (const body of [
    `rm ${outside}`,
    'git push origin $b'
  ]) {
    asks(`for b in a b; do echo "$(git rev-list --count main..$b)"; ${body}; done`)
    asks(`git branch | while read b; do ${body}; done`)
  }
})

test('git -C another repo with a writing subcommand still asks', () => {
  // Only the subcommands the guard asks about at all: it has no rule for commit, reset, checkout, branch -D or stash.
  for (const sub of ['clean -fd', 'push origin main']) {
    asks(`git -C ${other} ${sub}`)
    asks(`for r in a b; do git -C ${other}/$r ${sub}; done`)
  }
})

test('cd outside the project then an rm loop still asks', () => {
  asks(`cd ${posix(join(base, 'elsewhere'))} && for f in a b; do rm $f; done`)
  asks(`cd ${other} && for f in a b; do rm -f "$f"; done`)
  asks(`cd ${posix(worktree)} && for f in a b; do rm ${outside}; done`, posix(worktree))
})

test('quoted text that a shell runs, with a variable as its command name, still asks', () => {
  for (const c of [
    `bash -c '$X ${outside}'`,
    `sh -c "$CMD ${outside}"`,
    `eval "$X ${outside}"`,
    `xargs -I{} sh -c '$X {}'`,
    `find . -exec sh -c '$X "$1"' _ {} \\;`,
    `ssh host "$X ${outside}"`,
    `watch "$X ${outside}"`,
    'timeout 5 bash -c \'$X\'',
    `powershell -c '$x ${outside}'`
  ]) asks(c)
})

test('printed text that a shell, a script file, a wrapper or awk could run still asks', () => {
  for (const c of [
    `R=rm; echo "$R -rf ${outside}" | sh`,
    `R=rm; echo "$R -rf ${outside}" | bash`,
    `R=rm; echo "$R -rf ${outside}" | xargs sh -c`,
    `R=rm; echo "$R -rf ${outside}" | python`,
    `R=rm; echo "$R -rf ${outside}" > s.sh && ./s.sh`,
    `R=rm; echo "$R -rf ${outside}" >s.sh; ./s.sh`,
    `R=rm; timeout 5 $(echo "$R -rf ${outside}")`,
    `R=rm; stdbuf -o0 $(echo "$R -rf ${outside}")`,
    `R=rm; x=$(echo "$R -rf ${outside}"); eval "$x"`,
    `R=rm; source <(echo "$R -rf ${outside}")`,
    `R=rm; . <(echo "$R -rf ${outside}")`,
    `R=rm; echo "$R -rf ${outside}" | while read l; do eval "$l"; done`,
    `R=rm; echo "$R -rf ${outside}" | tee s.sh`,
    `echo "rm -rf ${outside}" | awk '{system($0)}'`,
    `R=rm; awk -v c="$R -rf ${outside}" 'BEGIN{system(c)}'`,
    `R=rm; printf "$R -rf ${outside}" | sh`,
    `R=rm; S=/bin/s; printf "#!\${S}h\\n$R -rf ${outside}\\n" | sort -o s.sh; ./s.sh`,
    `R=rm; S=/bin/s; printf "#!\${S}h\\n$R -rf ${outside}\\n" | uniq - s.sh; ./s.sh`,
    `R=rm; S=/bin/s; echo $'\\'' >/dev/null; printf "#!\${S}h\\n$R -rf ${outside}\\n" > s.sh; ./s.sh 'x'`,
    `R=rm; S=/bin/s; printf "#!\${S}h\\n$R -rf ${outside}\\n" | while sort -o s.sh; do break; done; ./s.sh`,
    `R=rm; S=/bin/s; printf "#!\${S}h\\n$R -rf ${outside}\\n" | while read l; do uniq - s.sh; done; ./s.sh`,
    `R=rm; printf "$R -rf ${outside}" | while read l; do cp /dev/stdin s.sh; done; ./s.sh`,
    `R=rm; printf "$R -rf ${outside}" | while sort -o s.sh; do break; done`,
    `R=rm; printf "$R -rf ${outside}" | while uniq - s.sh; do break; done`,
    `R=rm; printf "$R -rf ${outside}" | while cp /dev/stdin s.sh; do break; done`,
    `R=rm; printf "$R -rf ${outside}" | until sort -o s.sh; do break; done`,
    `R=rm; printf "$R -rf ${outside}" | while read l; do $(echo x); done`,
    `R=rm; printf "$R -rf ${outside}" | while read l; do echo "$(sort -o s.sh)"; done`,
    `R=rm; printf "$R -rf ${outside}" | while read l; do echo "\`sort -o s.sh\`"; done`,
    `echo x # it's\nR=rm; $R -rf ${outside} # '`,
    `cat <<E\necho it's\nE\nR=rm; $R -rf ${outside}; echo 'done'`
  ]) asks(c)
})

// Collects every command that did not ask, so one run shows them all.
const asksAll = (cs: string[]): void =>
  assert.deepEqual(
    cs.filter((c) => {
      try {
        asks(c)
        return false
      } catch {
        return true
      }
    }),
    []
  )

test('a subshell in a loop body, a name from data, a quoted option and a lookalike /dev/null still ask', () => {
  const pre = `R=rm; S=/bin/s; printf "#!\${S}h\\n$R -rf ${outside}\\n" | `
  const data = `R=rm; echo 'a[\\$($R -rf ${outside})]' | `
  asksAll([
    `${pre}while (uniq - s.sh); do break; done`,
    `${pre}while read l; do (sort -o s.sh); done`,
    `${data}while read v; do printf -v "$v" 1; done`,
    `${data}while read v; do read "$v"; done`,
    `${data}while read v; do [ -v "$v" ]; done`,
    `${data}while read v; do test -v "$v"; done`,
    `R=rm; printf "$R -rf ${outside}" | while read b; do echo "$(git rev-list --out=s.sh main)"; done`,
    `R=rm; printf "$R -rf ${outside}" | while read b; do echo "$(git rev-parse "--output" x)"; done`,
    `R=rm; printf "$R -rf ${outside}" | while read b; do echo "$(git rev-list --count --max-count=2x main)"; done`,
    `R=rm; printf "$R -rf ${outside}" >/dev/null.sh`
  ])
})

test('a setter whose name comes from data asks anywhere in a command', () => {
  asksAll([
    'printf -v "$V" 1',
    'read "$V" < f',
    'read -r $V < f',
    'mapfile -t "$V" < f',
    'readarray -t "$V" < f',
    'getopts ab "$V"',
    'declare "$V"=1',
    'typeset "$V"=1',
    'local "$V"=1',
    'export "$V"=1',
    'readonly "$V"=1',
    'unset "$V"',
    '[ -v "$V" ]',
    'test -v "$V"',
    '[[ -v "$V" ]]',
    'x=1; \\read "$V"'
  ])
})

test('plain read-only loops with literal names still run', () => {
  runs('git branch | while read -r b; do printf "%s\\n" "$b"; done')
  runs('export PATH="$PATH:/x"; local_name=1; unset foo')
})

test('a while read loop asks: an unquoted $b from read word-splits into git options', () => {
  asks('git branch --format="%(refname:short)" | while read b; do echo "$b $(git rev-list --count main..$b)"; done')
  asks('git branch | while read b; do echo "$b $(git rev-parse --abbrev-ref --verify main..$b)"; done')
})

test('a substitution or an unquoted variable as a command name still asks', () => {
  asks('for b in a b; do $(echo rm) x; done')
  asks('c=rm; for b in a b; do $c x; done')
  asks('for b in a b; do $b; done')
  asks(`for b in a b; do $(git rev-list --count main..$b) ${outside}; done`)
})
