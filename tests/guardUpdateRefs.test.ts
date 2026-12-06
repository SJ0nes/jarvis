import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, readBranch, needsUser } from '../hooks/guard.mjs'

const base = mkdtempSync(join(tmpdir(), 'jarvis-ur-'))
// Pin git's config so the machine's own global and system settings cannot change a result.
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
const setGlobal = (text: string): void => writeFileSync(globalFile, text)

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

const ask = (command: string, cwd: string): { allow: boolean; key?: string; message?: string } => {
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

const forms = ['git rebase feat/other', 'git rebase feat/other | tail -5', 'git rebase --onto feat/other feature-a | tail -3']

test('with the setting unset, rebases run as they did', () => {
  for (const c of forms) runs(c)
  runs('git rebase feat/other', project)
})

test('--update-refs anywhere asks, even with the setting unset', () => {
  asks('git rebase --update-refs feat/other')
  asks('git rebase feat/other --update-refs')
  asks('git rebase --update-refs feat/other | tail -5')
})

test('rebase.updateRefs on globally asks, and the reason names --no-update-refs', () => {
  setGlobal('[rebase]\n\tupdateRefs = true\n')
  for (const c of forms) asks(c)
  asks('git rebase feat/other', project)
  const why = needsUser('Bash', { command: 'git rebase feat/other' }, [], { cwd: wt, project, branch: 'wt-branch', branchKnown: true })
  assert.match(String(why), /--no-update-refs/)
})

test('--no-update-refs skips the check', () => {
  setGlobal('[rebase]\n\tupdateRefs = true\n')
  runs('git rebase --no-update-refs feat/other')
  runs('git rebase --no-update-refs feat/other', project)
  asks('git rebase --no-update-refs --update-refs feat/other')
})

test('a false setting runs; a setting that cannot be read asks', () => {
  setGlobal('[rebase]\n\tupdateRefs = false\n')
  for (const c of forms) runs(c)
  setGlobal('[rebase]\n\tupdateRefs = banana\n')
  for (const c of forms) asks(c)
  setGlobal('')
})

test('a local setting counts too', () => {
  git(project, 'config', 'rebase.updateRefs', 'true')
  asks('git rebase feat/other', project)
  git(project, 'config', '--unset', 'rebase.updateRefs')
  runs('git rebase feat/other', project)
})

const other = join(base, 'other')
mkdirSync(other, { recursive: true })
git(base, 'init', '-q', '-b', 'main', other)

test('a commit message that mentions rebase and --update-refs is data and runs; a real rebase beside it still asks', () => {
  const commit = 'git commit -q -m "Make a rebase ask when rebase.updateRefs is on: --update-refs asks, --no-update-refs skips" -- a.txt'
  runs(commit)
  setGlobal('[rebase]\n\tupdateRefs = true\n')
  runs(commit)
  runs(`git commit -q -m "git rebase --update-refs main" -- a.txt && git log --oneline -1`)
  runs(`cd ${wt.replace(/\\/g, '/')} && git add a.txt && ${commit} && git log --oneline -1`)
  asks(`${commit} && git rebase feat/other`)
  setGlobal('')
  asks(`${commit} && git rebase --update-refs feat/other`)
})

test('--no-update-refs counts only as a word of the same rebase', () => {
  setGlobal('[rebase]\n\tupdateRefs = true\n')
  asks('git rebase feat/other; echo --no-update-refs')
  asks('git rebase feat/other && echo "--no-update-refs"')
  asks('git rebase --no-update-refs feat/other && git rebase feat/other')
  asks('git rebase feat/other -- --no-update-refs')
  runs('git rebase --no-update-refs feat/other | tail -5')
  setGlobal('')
})

test('the setting is read where the rebase runs, not at another command\'s -C', () => {
  git(project, 'config', 'rebase.updateRefs', 'true')
  asks(`git -C ${other.replace(/\\/g, '/')} status && git rebase feat/other`)
  git(project, 'config', '--unset', 'rebase.updateRefs')
})

test('a git alias that runs a rebase counts as one', () => {
  asks('git -c alias.rb=rebase rb feat/other')
  asks('GIT_CONFIG_PARAMETERS="\'alias.rb=rebase\'" git rb feat/other')
  setGlobal('[alias]\n\trb = rebase\n\trbx = !git rebase --update-refs\n\tst = status\n')
  runs('git rb feat/other')
  asks('git rbx feat/other')
  setGlobal('[rebase]\n\tupdateRefs = true\n[alias]\n\trb = rebase\n\tsh = !git rebase\n\tst = status\n')
  asks('git rb feat/other')
  asks('git sh feat/other')
  runs('git st')
  runs('git rev-list --count HEAD')
  setGlobal('[alias]\n\tsf = submodule foreach git rebase x\n\tbs = bisect run git pull\n')
  asks('git sf')
  asks('git bs')
  setGlobal('')
})

test('an abbreviation of --update-refs asks', () => {
  asks('git rebase --update-ref feat/other')
  asks('git rebase --upd feat/other')
  asks('git rebase --update-refs=true feat/other')
  runs('git rebase --no-update-refs feat/other')
})

test('a variable that could change which config git reads asks', () => {
  asks('HOME=/x git rebase feat/other')
  asks('XDG_CONFIG_HOME=/x git rebase feat/other')
  asks('export XDG_CONFIG_HOME=/x; git rebase feat/other')
  asks('env HOME=/x git rebase feat/other')
  asks('bash -c "HOME=/x git rebase feat/other"')
  asks("sh -c 'XDG_CONFIG_HOME=/x git rebase feat/other'")
  setGlobal('')
  asks('for HOME in /x; do git rebase feat/other; done')
  asks('read HOME <<< /x; git rebase feat/other')
  asks('printf -v HOME /x; git rebase feat/other')
  asks('V=HOME; printf -v "$V" /x; git rebase feat/other')
  asks('mapfile -t HOME < f; git rebase feat/other')
  asks('readarray -t "$V" < f; git rebase feat/other')
  asks('read "$V" <<< /x; git rebase feat/other')
  asks('XDG_CONFIG_HOME=/x; git rebase feat/other')
  // Nothing has to be read for a rebase that turns the setting off itself.
  const why = needsUser('Bash', { command: 'FOO=1 git rebase --no-update-refs feat/other' }, [], { cwd: wt, project, branch: 'wt-branch', branchKnown: true })
  assert.doesNotMatch(String(why), /--no-update-refs/)
  runs('git rebase --no-update-refs feat/other | tail -5')
})

test('a variable setter, eval or let before a rebase asks about update-refs', () => {
  setGlobal('')
  const miss = [
    'mapfile -t V < f; git rebase feat/other',
    'readarray -t V < f; git rebase feat/other',
    'printf -v V x; git rebase feat/other',
    'printf -vV x; git rebase feat/other',
    'getopts ab V; git rebase feat/other',
    'read -r V; git rebase feat/other',
    '"read" -r V; git rebase feat/other',
    '\\mapfile -t V < f; git rebase feat/other',
    'let "$(printf HOM)E=1"; git rebase feat/other',
    '(( x = 1 )); git rebase feat/other'
  ].filter((c) => !/--no-update-refs/.test(String(needsUser('Bash', { command: c }, [], { cwd: wt, project, branch: 'wt-branch', branchKnown: true }))))
  assert.deepEqual(miss, [])
  asks('eval "$(printf HOM)E=/x"; git rebase feat/other')})

test('an alias git would expand differently from a plain split asks', () => {
  setGlobal('[alias]\n\techo = !echo hi\n\trb = rebase\n\trb2 = rb\n\trbo = -c rebase.updateRefs=true rebase\n\trbq = rebase \\"--upd\\"\n\trbn = rebase --no-update-refs\n')
  asks('git echo')
  asks('git rb2 feat/other')
  asks('git rbo feat/other')
  asks('git rbq feat/other')
  asks('git Status')
  setGlobal('[rebase]\n\tupdateRefs = true\n[alias]\n\trbn = rebase --no-update-refs\n')
  runs('git rbn feat/other')
  asks('git rbn --update-ref feat/other')
  setGlobal('')
})

test('inline settings and a pull --rebase ask', () => {
  asks('git -c rebase.updateRefs=true rebase feat/other')
  asks('git -c rebase.updateRefs=true rebase feat/other | tail -5')
  asks('GIT_CONFIG_PARAMETERS="\'rebase.updateRefs=true\'" git rebase feat/other')
  asks('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=rebase.updateRefs GIT_CONFIG_VALUE_0=true git rebase feat/other')
  asks('git pull --rebase')
  asks('git pull --rebase origin feat/other')
})
