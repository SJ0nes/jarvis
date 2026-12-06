import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const posix = (p: string): string => p.replace(/\\/g, '/')
const base = mkdtempSync(join(tmpdir(), 'jarvis-del-'))
const project = join(base, 'proj')
const elsewhere = join(base, 'elsewhere')
mkdirSync(project, { recursive: true })
mkdirSync(elsewhere, { recursive: true })
writeFileSync(join(project, 'a.txt'), 'x')
writeFileSync(join(elsewhere, 'x.txt'), 'x')

function dropLink(p: string): void {
  try {
    unlinkSync(p)
  } catch {
    try {
      rmdirSync(p)
    } catch {
      // not there
    }
  }
}

const gitId = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
/** A real linked worktree of the project repo (made on first use) at .claude/worktrees/<id>. */
function addWorktree(id: string): string {
  try {
    lstatSync(join(project, '.git'))
  } catch {
    execFileSync('git', ['init', '-q', project])
    execFileSync('git', ['-C', project, ...gitId, 'commit', '-q', '--allow-empty', '-m', 'root'])
  }
  const wt = join(project, '.claude', 'worktrees', id)
  execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '--detach', wt])
  return wt
}
function dropWorktrees(): void {
  rmSync(join(project, '.claude', 'worktrees'), { recursive: true, force: true })
  try {
    execFileSync('git', ['-C', project, 'worktree', 'prune'])
  } catch {
    // no repo yet
  }
}

function ask(command: string, tool = 'Bash', grants: Record<string, unknown> = {}): { allow: boolean; key?: string; reason?: string } {
  const event = { tool_name: tool, tool_input: { command }, cwd: project, session_id: 'sess-own' }
  return decide(event, join(base, 'approvals.json'), undefined, { project, sessionId: 'sess-own', ...grants })
}
function asks(command: string, tool = 'Bash'): void {
  const d = ask(command, tool)
  assert.equal(d.allow, false, command)
  assert.match(String(d.key), /^[0-9a-f]{16}$/, command)
}

test('a delete of one file inside the project is allowed', () => {
  assert.equal(ask(`rm "${posix(join(project, 'a.txt'))}"`).allow, true)
  assert.equal(ask('rm a.txt').allow, true)
  assert.equal(ask('rm -f build/*.o').allow, true)
})

test('a delete outside the project asks, whatever the spelling', () => {
  const out = posix(join(elsewhere, 'x.txt'))
  const d = ask(`rm "${out}"`)
  assert.equal(d.allow, false)
  assert.match(String(d.key), /^[0-9a-f]{16}$/)
  assert.match(String(d.reason), /outside the project/)
  asks(`rm.exe "${out}"`)
  asks(`del "${out}"`)
  asks(`del /q "${out}"`, 'PowerShell')
  asks(`Remove-Item "${out}"`, 'PowerShell')
  asks(`Remove-Item -Path "${out}"`)
  asks(`ri "${out}"`, 'PowerShell')
  asks(`unlink "${out}"`)
  asks(`bash -c "rm ${out}"`)
  asks(`sh -c 'rm /x'`)
  asks(`bash -c "rm /x"`)
  asks(`powershell -Command "Remove-Item ${out}"`)
  asks(`rm ../elsewhere/x.txt`)
  asks(`rm a.txt "${out}"`)
  asks(`git clean -fd "${out}"`)
})

test('a leading plain cd moves where a relative name is read', () => {
  const to = posix(elsewhere)
  if (/^[A-Za-z0-9._+@,=:/-]+$/.test(to)) asks(`cd ${to} && rm x.txt`)
  asks('cd .. && rm x.txt')
})

test('git clean, a hidden command word, a comma list, robocopy and rimraf ask when they reach outside', () => {
  const to = posix(elsewhere)
  asks(`cd ${to}; git clean -fdx`)
  asks(`export GIT_WORK_TREE=${to}; git clean -fdx`)
  asks(`GIT_DIR=${to}/.git git clean -fdx`)
  asks(`git -c core.worktree=${to} clean -fdx`)
  asks(`git --work-tree=${to} clean -fdx`)
  asks(`git -C ${to} clean -fdx`)
  asks(`X=rm; $X ${to}/x.txt`)
  asks(`\`echo rm\` ${to}/x.txt`)
  asks(`Remove-Item a,${elsewhere}\\x.txt`, 'PowerShell')
  asks(`robocopy C:/empty ${to} /MIR`)
  asks(`robocopy ${to}/a ${to}/b /PURGE`)
  asks(`npx rimraf ${to}`)
  asks(`pnpm dlx rimraf ${to}`)
  asks(`yarn dlx rimraf ${to}`)
  asks(`rimraf ${to}`)
  assert.equal(ask('git clean -n').allow, true)
  assert.equal(ask('robocopy a b /E').allow, true)
  assert.equal(ask('npx rimraf dist').allow, true)
})

test('a target that cannot be read as a plain literal asks', () => {
  asks('rm $HOME/x')
  asks('rm "$X"')
  asks('rm `echo x`')
  asks('rm $(echo x)')
  asks('rm ~/x')
  asks('rm ../*.txt')
  asks(`rm "${posix(elsewhere)}/*.txt"`)
})

// B3: a recursive delete of the lead's own scratchpad or worktree folder does not ask; everything else still does.
test('a recursive delete of the own scratchpad or a worktree runs, and every doubtful form still asks', () => {
  const anyDir = join(tmpdir(), 'claude', 'jarvis-del-test-b3')
  const scratch = join(anyDir, 'sess-own', 'scratchpad')
  const other = join(anyDir, 'sess-other', 'scratchpad')
  const worktrees = join(project, '.claude', 'worktrees')
  const wt = join(worktrees, 'abc')
  try {
    // A worktree is only removed unasked when it is a clean, real linked worktree of the project.
    addWorktree('abc')
    addWorktree('solo')
    for (const d of [join(scratch, 'sub', 'deep'), join(other, 'sub'), join(wt, 'src')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(scratch, 'sub', 'f.txt'), 'x')
    const rf = (p: string): string => `rm -rf "${posix(p)}"`
    assert.equal(ask(rf(join(scratch, 'sub'))).allow, true)
    assert.equal(ask(rf(scratch)).allow, true)
    assert.equal(ask(rf(wt)).allow, true)
    assert.equal(ask(rf(join(wt, 'src'))).allow, true)
    const plain = /^[A-Za-z0-9._+@,=:/-]+$/.test(posix(project))
    if (plain) assert.equal(ask(`cd ${posix(project)} && rm -rf .claude/worktrees/solo`).allow, true)
    if (plain) assert.equal(ask(`cd ${posix(project)} && rm -rf "${posix(join(worktrees, 'solo'))}"`).allow, true)

    asks(rf(worktrees))
    asks(rf(join(project, '.claude')))
    asks(rf(other))
    asks(rf(join(other, 'sub')))
    asks(rf(join(anyDir, 'sess-own')))
    asks(rf(join(worktrees, 'missing')))
    asks(rf(join(scratch, 'missing')))
    asks(`rm -rf "${posix(join(scratch, 'sub'))}" "${posix(elsewhere)}"`)
    asks(`rm -rf "${posix(join(scratch, 'sub'))}" /elsewhere`)
    asks(`rm -rf "${posix(join(scratch, 'sub'))}/*"`)
    asks(`rm -rf "${posix(join(scratch, 'sub'))}/$X"`)
    asks(`rm -rf $SCRATCH`)
    asks(`ln -s a b && ${rf(join(scratch, 'sub'))}`)
    asks(`mklink /J a b && ${rf(join(scratch, 'sub'))}`)
    asks(`${rf(join(scratch, 'sub'))}; echo done`)
    asks(`${rf(join(scratch, 'sub'))} > out.txt`)

    // A real junction inside the folder, and the target itself a junction.
    const inner = join(scratch, 'sub', 'link')
    mkdirSync(elsewhere, { recursive: true })
    symlinkSync(elsewhere, inner, 'junction')
    assert.equal(lstatSync(inner).isSymbolicLink(), true)
    asks(rf(join(scratch, 'sub')))
    const self = join(wt, 'self')
    symlinkSync(elsewhere, self, 'junction')
    assert.equal(lstatSync(self).isSymbolicLink(), true)
    asks(rf(self))
    // A junction as the folder above the target leads out of the folder.
    const via = join(worktrees, 'via')
    symlinkSync(elsewhere, via, 'junction')
    asks(rf(join(via, 'x.txt')))
    assert.equal(lstatSync(join(elsewhere, 'x.txt')).isFile(), true)
  } finally {
    // Links first, so nothing is ever removed through one.
    for (const l of [join(worktrees, 'via'), join(wt, 'self'), join(scratch, 'sub', 'link')]) dropLink(l)
    rmSync(anyDir, { recursive: true, force: true })
    dropWorktrees()
  }
})

test('a junction in the path of a plain delete leads outside, so it asks', () => {
  const lnk = join(project, 'lnk')
  try {
    symlinkSync(elsewhere, lnk, 'junction')
    assert.equal(lstatSync(lnk).isSymbolicLink(), true)
    asks('rm lnk/x.txt')
    asks('rm lnk/missing.txt')
    asks(`rm "${posix(join(lnk, 'x.txt'))}"`)
    assert.equal(ask('rm a.txt').allow, true)
    assert.equal(lstatSync(join(elsewhere, 'x.txt')).isFile(), true)
  } finally {
    dropLink(lnk)
  }
})

test('any cd, pushd, eval or location change makes a relative delete ask', () => {
  asks('builtin cd /c/x; rm f')
  asks('command cd /c/x; rm f')
  asks('X=1 cd /c/x; rm f')
  asks(`eval 'cd /c/x'; rm f`)
  asks('pushd /c/x; rm f')
  asks('Push-Location C:/x; rm f', 'PowerShell')
  asks('Set-Location C:/x; rm f', 'PowerShell')
  asks('sl C:/x; rm f', 'PowerShell')
  asks('chdir /c/x; rm f')
  asks('cd /c/x; echo $(rm f)')
})

test('a delete word anywhere but at the head of its command asks', () => {
  asks('xargs -n 1 rm')
  asks('sudo -u root rm /c/x/f')
  asks('env -C /c/x rm f')
  asks('nice -n 5 rm /c/x/f')
  asks('timeout 10 rm /c/x/f')
  asks('busybox rm /c/x/f')
  asks('find /c/x -delete')
  asks('find /c/x -exec rm {} \\;')
  asks('cmd //c del C:\\\\x\\\\f')
  asks('powershell Remove-Item C:/x/f')
  asks(`[IO.File]::Delete('C:/x/f')`, 'PowerShell')
  asks('GIT_WORK_TREE=/c/x git clean -fdx')
  asks('git -C /c/x clean -fdx')
  asks('env git clean -fdx')
  asks('X=1 rm f.txt')
  asks('shred /c/x/f')
  assert.equal(ask('rm f.txt').allow, true)
  // `rm -rf` inside the project still asks, but by the recursive-delete rule, not as a delete outside.
  assert.doesNotMatch(String(ask('rm -rf build').reason), /outside the project/)
})

test('a recursive delete of a worktree runs only when it is a clean git checkout', () => {
  const worktrees = join(project, '.claude', 'worktrees')
  const rf = (id: string): string => `rm -rf "${posix(join(worktrees, id))}"`
  try {
    mkdirSync(join(worktrees, 'plain'), { recursive: true })
    for (const id of ['dirty', 'modified', 'clean', 'ignored']) addWorktree(id)
    // An ignored file is work git status hides: the worktree is not clean.
    writeFileSync(join(worktrees, 'ignored', '.gitignore'), 'data.txt\n')
    writeFileSync(join(worktrees, 'ignored', 'data.txt'), 'x')
    const gi = ['-C', join(worktrees, 'ignored'), '-c', 'user.name=t', '-c', 'user.email=t@example.com']
    execFileSync('git', [...gi, 'add', '.gitignore'])
    execFileSync('git', [...gi, 'commit', '-q', '-m', 'one'])
    asks(rf('ignored'))
    writeFileSync(join(worktrees, 'dirty', 'new.txt'), 'x')
    writeFileSync(join(worktrees, 'modified', 'f.txt'), 'x')
    const g = ['-C', join(worktrees, 'modified'), '-c', 'user.name=t', '-c', 'user.email=t@example.com']
    execFileSync('git', [...g, 'add', 'f.txt'])
    execFileSync('git', [...g, 'commit', '-q', '-m', 'one'])
    writeFileSync(join(worktrees, 'modified', 'f.txt'), 'changed')
    asks(rf('dirty'))
    asks(rf('modified'))
    assert.equal(ask(rf('clean')).allow, true)
    asks(rf('plain'))
  } finally {
    dropWorktrees()
  }
})

// A lead controls what is inside its worktree, so the clean check must not trust it: git settings there can run code.
test('a worktree whose git settings could run code, or whose .git is not the project own link, asks', () => {
  const worktrees = join(project, '.claude', 'worktrees')
  const rf = (id: string): string => `rm -rf "${posix(join(worktrees, id))}"`
  const cfg = (...a: string[]): void => void execFileSync('git', ['-C', project, 'config', ...a])
  const marker = join(base, 'fsmonitor-ran.txt')
  try {
    addWorktree('good')
    assert.equal(ask(rf('good')).allow, true)
    // Harmless keys stay allowed.
    cfg('remote.origin.url', 'https://example.com/x.git')
    cfg('branch.main.remote', 'origin')
    cfg('user.name', 't')
    assert.equal(ask(rf('good')).allow, true)

    // core.fsmonitor: a plain git status would run this command. The check overrides it, so the command never runs.
    cfg('core.fsmonitor', `echo ran > "${posix(marker)}"`)
    ask(rf('good'))
    assert.equal(lstatSyncOrNull(marker), null, 'the fsmonitor command must never run')
    cfg('--unset', 'core.fsmonitor')
    // core.hooksPath is overridden too (a repo using .githooks sets it), so it stays allowed.
    cfg('core.hooksPath', 'hooks')
    assert.equal(ask(rf('good')).allow, true)
    cfg('--unset', 'core.hooksPath')

    cfg('filter.x.clean', 'cat')
    asks(rf('good'))
    cfg('--unset', 'filter.x.clean')
    cfg('include.path', 'nowhere')
    asks(rf('good'))
    cfg('--unset', 'include.path')
    cfg('core.sshCommand', 'whatever')
    asks(rf('good'))
    cfg('--unset', 'core.sshCommand')
    assert.equal(ask(rf('good')).allow, true)

    // A submodule the lead made: git status would go into it and run a clean filter from the submodule's own config.
    const wt = addWorktree('withsub')
    const sub = join(wt, 'sub')
    const filterRan = join(base, 'filter-ran.txt')
    execFileSync('git', ['init', '-q', sub])
    writeFileSync(join(sub, '.gitattributes'), '* filter=x\n')
    writeFileSync(join(sub, 'f.txt'), 'one\n')
    execFileSync('git', ['-C', sub, 'add', '.'])
    execFileSync('git', ['-C', sub, ...gitId, 'commit', '-q', '-m', 'sub'])
    execFileSync('git', ['-C', sub, 'config', 'filter.x.clean', `echo ran > "${posix(filterRan)}"; cat`])
    writeFileSync(join(sub, 'f.txt'), 'two, longer\n')
    const head = execFileSync('git', ['-C', sub, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    execFileSync('git', ['-C', wt, 'update-index', '--add', '--cacheinfo', `160000,${head},sub`])
    asks(rf('withsub'))
    assert.equal(lstatSyncOrNull(filterRan), null, 'a submodule filter must never run')

    // A .git that is a directory, a gitdir of another repo or of another worktree name, a link, or an odd file.
    execFileSync('git', ['init', '-q', join(worktrees, 'dotdir')])
    asks(rf('dotdir'))
    const foreign = join(base, 'foreign-repo')
    execFileSync('git', ['init', '-q', foreign])
    execFileSync('git', ['-C', foreign, ...gitId, 'commit', '-q', '--allow-empty', '-m', 'root'])
    execFileSync('git', ['-C', foreign, 'worktree', 'add', '-q', '--detach', join(base, 'foreign-wt')])
    const gitFile = (id: string, text: string): void => {
      mkdirSync(join(worktrees, id), { recursive: true })
      writeFileSync(join(worktrees, id, '.git'), text)
    }
    gitFile('other', `gitdir: ${posix(join(foreign, '.git', 'worktrees', 'foreign-wt'))}\n`)
    asks(rf('other'))
    gitFile('wrongname', `gitdir: ${posix(join(project, '.git', 'worktrees', 'good'))}\n`)
    asks(rf('wrongname'))
    gitFile('twolines', `gitdir: ${posix(join(project, '.git', 'worktrees', 'twolines'))}\nx\n`)
    asks(rf('twolines'))
    gitFile('junk', 'not a gitdir line\n')
    asks(rf('junk'))
    assert.equal(ask(rf('good')).allow, true)
  } finally {
    dropWorktrees()
    for (const k of ['core.fsmonitor', 'filter.x.clean', 'include.path', 'core.hooksPath', 'core.sshCommand']) {
      try {
        cfg('--unset', k)
      } catch {
        // already unset
      }
    }
    rmSync(join(base, 'foreign-wt'), { recursive: true, force: true })
    rmSync(join(base, 'foreign-repo'), { recursive: true, force: true })
  }
})

function lstatSyncOrNull(p: string): unknown {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

test('a delete inside the lead own scratchpad or a worktree is not a delete outside', () => {
  const scratch = join(tmpdir(), 'claude', 'jarvis-del-test-any', 'sess-own', 'scratchpad')
  const other = join(tmpdir(), 'claude', 'jarvis-del-test-any', 'sess-other', 'scratchpad')
  try {
    assert.equal(ask(`rm "${posix(join(scratch, 'f.txt'))}"`).allow, true)
    asks(`rm "${posix(join(other, 'f.txt'))}"`)
    assert.equal(ask(`rm "${posix(join(project, '.claude', 'worktrees', 'abc', 'f.txt'))}"`).allow, true)
    assert.equal(realpathSync.native(base).length > 0, true)
  } finally {
    rmSync(join(tmpdir(), 'claude', 'jarvis-del-test-any'), { recursive: true, force: true })
  }
})
