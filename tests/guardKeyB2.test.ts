import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { actionKey, decide, keyParts, refusalRecord } from '../hooks/guard.mjs'
import { acceptRefusalLines } from '../src/main/waiting.ts'

const PROJECT = '/c/work/app'
const WORKTREE = PROJECT + '/.claude/worktrees/x'
const RM = 'rm -rf /c/work/app/.claude/worktrees/agent-x && git worktree prune'
const event = (command: string, cwd: string, extra: Record<string, unknown> = {}) => ({ tool_name: 'Bash', cwd, tool_input: { command, ...extra } })
const keyOf = (e: ReturnType<typeof event>, project: string = PROJECT) => {
  const p = keyParts(e.tool_name, e.tool_input, e.cwd, project)
  return actionKey(e.tool_name, p.input, p.where)
}
const approvalsWith = (keys: string[]) => {
  const f = join(mkdtempSync(join(tmpdir(), 'jarvis-keyb2-')), 'approvals.json')
  writeFileSync(f, JSON.stringify(keys))
  return f
}

test('the same command from the project root and from a worktree under it gives one key', () => {
  assert.equal(keyOf(event(RM, PROJECT)), keyOf(event(RM, WORKTREE)))
})

test('a folder outside the project keeps its own key, and a sibling with the same name prefix is outside too', () => {
  const root = keyOf(event(RM, PROJECT))
  assert.notEqual(keyOf(event(RM, '/c/work/added')), root)
  assert.notEqual(keyOf(event(RM, '/c/work/app2')), root)
  assert.notEqual(keyOf(event(RM, '/c/work/added')), keyOf(event(RM, '/c/work/other')))
  assert.equal(keyOf(event(RM, 'C:\\Work\\App\\.claude\\worktrees\\x')), root)
})

test('description, timeout, run_in_background and extra spaces outside quotes do not change the key', () => {
  const base = keyOf(event('git merge --ff-only task/x', PROJECT))
  assert.equal(keyOf(event('git merge --ff-only task/x', PROJECT, { description: 'd', timeout: 5000, run_in_background: true })), base)
  assert.equal(keyOf(event('  git   merge \t --ff-only  task/x \r\n', PROJECT)), base)
  assert.equal(keyOf(event('git merge --ff-only task/x', PROJECT, { description: 'other' })), base)
})

test('quoted spacing, a newline, the sandbox flag, the command or the project folder change the key', () => {
  const base = keyOf(event('echo "a  b"', PROJECT))
  assert.notEqual(base, keyOf(event('echo "a b"', PROJECT)))
  assert.notEqual(keyOf(event("echo 'a  b'", PROJECT)), keyOf(event("echo 'a b'", PROJECT)))
  assert.notEqual(keyOf(event('git merge x\ngit push', PROJECT)), keyOf(event('git merge x git push', PROJECT)))
  assert.notEqual(keyOf(event('git merge x', PROJECT)), keyOf(event('git merge x', PROJECT, { dangerouslyDisableSandbox: true })))
  assert.notEqual(keyOf(event('git merge x', PROJECT)), keyOf(event('git merge y', PROJECT)))
  assert.notEqual(keyOf(event('git merge x', '/c/work/other'), '/c/work/other'), keyOf(event('git merge x', PROJECT)))
  assert.equal(keyOf(event('git merge x', PROJECT), 'C:\\Work\\App\\'), keyOf(event('git merge x', PROJECT)))
  // A leading cd stays in the command text.
  assert.notEqual(keyOf(event('cd /c/work/a && git merge x', PROJECT)), keyOf(event('cd /c/work/b && git merge x', PROJECT)))
})

test('a heredoc body keeps its spacing, and a command read without confidence only loses CRLF and its ends', () => {
  const doc = (body: string) => `cat > f <<'EOF'\n${body}\nEOF`
  assert.notEqual(keyOf(event(doc('a  b'), PROJECT)), keyOf(event(doc('a b'), PROJECT)))
  assert.equal(keyParts('Bash', { command: 'echo  $(date)  x \r\n' }, PROJECT, PROJECT).input.command, 'echo  $(date)  x')
  assert.equal(keyParts('Bash', { command: 'a  b\r\nc  d' }, PROJECT, PROJECT).input.command, 'a b\nc d')
  assert.equal(keyParts('Bash', { command: 'echo a\\  b' }, PROJECT, PROJECT).input.command, 'echo a\\  b')
})

test('PowerShell text is not normalised: a changed space inside a backslash-quote string changes the key', () => {
  const ps = (command: string) => {
    const p = keyParts('PowerShell', { command }, PROJECT, PROJECT)
    return actionKey('PowerShell', p.input, p.where)
  }
  assert.notEqual(ps('Remove-Item "C:\\tmp\\" , "C:\\x  y\\"'), ps('Remove-Item "C:\\tmp\\" , "C:\\x y\\"'))
  assert.equal(keyParts('PowerShell', { command: 'a  b \r\n' }, PROJECT, PROJECT).input.command, 'a  b \r\n')
})

test('a parameter expansion keeps its spacing', () => {
  assert.notEqual(keyOf(event('echo ${x//  /_}', PROJECT)), keyOf(event('echo ${x// /_}', PROJECT)))
  assert.equal(keyOf(event('echo   ${x//  /_}', PROJECT)), keyOf(event('echo ${x//  /_}', PROJECT)))
})

test('another tool keeps its input minus description, with no folder', () => {
  const p = keyParts('Write', { file_path: 'a.txt', content: 'x', description: 'd', timeout: 3 }, WORKTREE, PROJECT)
  assert.deepEqual(p, { input: { file_path: 'a.txt', content: 'x', timeout: 3 }, where: '' })
})

test('an approval for the key lets the identical command through once, from another folder under the project', () => {
  const opts = { lead: 'L1', project: PROJECT }
  const first = decide(event(RM, WORKTREE, { description: 'one' }), approvalsWith([]), undefined, opts)
  assert.equal(first.allow, false)
  const file = approvalsWith([first.key])
  const again = event(RM + '  ', PROJECT, { description: 'two', timeout: 9 })
  assert.equal(decide(again, file, undefined, opts).allow, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  assert.equal(decide(again, file, undefined, opts).allow, false)
})

test('a yes recorded under session A lets the identical command through once in session B of the same project', () => {
  const opts = { lead: 'L1', project: PROJECT }
  const inSession = (session_id: string) => ({ ...event(RM, WORKTREE), session_id })
  const first = decide(inSession('session-a'), approvalsWith([]), undefined, opts)
  assert.equal(first.allow, false)
  const file = approvalsWith([first.key])
  assert.equal(decide(inSession('session-b'), file, undefined, opts).allow, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  assert.equal(decide(inSession('session-b'), file, undefined, opts).allow, false)
})

test('the project defaults to the event folder', () => {
  const a = decide(event(RM, PROJECT), approvalsWith([]), undefined, { lead: 'L1' })
  const b = decide(event(RM, PROJECT), approvalsWith([]), undefined, { lead: 'L1', project: PROJECT })
  assert.equal(a.key, b.key)
})

test('a refusal record passes the real waiting.ts reader and is kept', () => {
  const e = event(RM + '   ', WORKTREE, { description: 'd', timeout: 1 })
  const d = decide(e, approvalsWith([]), undefined, { lead: 'L1', project: PROJECT })
  assert.equal(d.allow, false)
  const rec = refusalRecord(e, d, 'L1', PROJECT)
  assert.equal(rec.where, '/c/work/app'.replace(/^\/c/, 'c:'))
  const line = JSON.stringify({ ...rec, session: 's1', at: 2000 })
  const kept = acceptRefusalLines(line, () => ({ sessionId: 's1', taskStartedAt: 0 }), 3000)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].key, d.key)
})
