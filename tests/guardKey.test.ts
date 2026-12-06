import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { actionKey, decide, keyParts, refusalRecord } from '../hooks/guard.mjs'
import { actionKey as mirrorKey, acceptRefusalLines } from '../src/main/waiting.ts'

const MERGE = 'cd /c/work/app && git merge --ff-only task/x'
const event = (command: string, cwd: string, extra: Record<string, unknown> = {}) => ({ tool_name: 'Bash', cwd, tool_input: { command, ...extra } })
/** The key with the project folder as the event's folder (the guard's default when no project is given). */
const keyOf = (e: ReturnType<typeof event>) => {
  const p = keyParts(e.tool_name, e.tool_input, e.cwd, e.cwd)
  return actionKey(e.tool_name, p.input, p.where)
}
const approvalsWith = (keys: string[]) => {
  const f = join(mkdtempSync(join(tmpdir(), 'jarvis-key-')), 'approvals.json')
  writeFileSync(f, JSON.stringify(keys))
  return f
}

test('a changed description gives the same key', () => {
  const a = event(MERGE, '/c/work/app', { description: 'Fast-forward to tokens' })
  const b = event(MERGE, '/c/work/app', { description: 'Fast-forward to token commits' })
  const none = event(MERGE, '/c/work/app')
  assert.equal(keyOf(a), keyOf(b))
  assert.equal(keyOf(a), keyOf(none))
  assert.equal(actionKey('Write', { file_path: 'a.txt', content: 'x', description: 'one' }), actionKey('Write', { file_path: 'a.txt', content: 'x' }))
})

test('a leading cd is part of the command text, and the folder in the key is the project folder, not the cd target', () => {
  // Same project folder: the same text gives one key whatever the cwd was.
  const k = (c: string, cwd: string, project: string) => {
    const p = keyParts('Bash', { command: c }, cwd, project)
    return actionKey('Bash', p.input, p.where)
  }
  assert.equal(k(MERGE, '/c/work/app/sub', '/c/work/app'), k(MERGE, 'C:\\Work\\App', '/c/work/app'))
  assert.notEqual(k('cd /c/work/a && git merge x', '/c/work/app', '/c/work/app'), k('cd /c/work/b && git merge x', '/c/work/app', '/c/work/app'))
  assert.equal(keyParts('Bash', { command: MERGE }, '/c/work/app/sub', '/c/work/app').where, 'c:/work/app')
})

test('the same plain command in two different folders gives different keys', () => {
  assert.notEqual(keyOf(event('git merge --ff-only task/x', '/c/work/app')), keyOf(event('git merge --ff-only task/x', '/c/work/other')))
  assert.equal(keyOf(event('git merge x', '/c/work/app/')), keyOf(event('git merge x', 'C:\\work\\APP')))
})

test('every other input field still counts, dangerouslyDisableSandbox included', () => {
  const plain = event(MERGE, '/c/work/app')
  assert.notEqual(keyOf(plain), keyOf(event(MERGE, '/c/work/app', { dangerouslyDisableSandbox: true })))
  // run_in_background (like timeout) no longer counts: see guardKeyB2.test.ts.
  assert.equal(keyOf(plain), keyOf(event(MERGE, '/c/work/app', { run_in_background: true })))
  assert.notEqual(actionKey('Write', { file_path: 'a.txt', content: 'x' }), actionKey('Write', { file_path: 'a.txt', content: 'y' }))
  assert.notEqual(actionKey('Bash', { command: 'x' }), actionKey('PowerShell', { command: 'x' }))
})

test('a file tool has no folder: the key is the tool and the input without description', () => {
  assert.equal(keyParts('Write', { file_path: 'a.txt' }, '/c/work/app', '/c/work/app').where, '')
  assert.equal(actionKey('Write', { file_path: 'a.txt' }, ''), actionKey('Write', { file_path: 'a.txt' }))
})

test('the guard and the copy in waiting.ts compute one key', () => {
  const inputs: [string, unknown][] = [
    ['Bash', { command: MERGE }],
    ['Bash', { command: MERGE, description: 'Fast-forward' }],
    ['Bash', { command: 'git merge x', description: 'd', dangerouslyDisableSandbox: true }],
    ['PowerShell', { command: 'git merge x' }],
    ['Write', { file_path: 'a.txt', content: 'x' }],
    ['Write', { file_path: 'a.txt', content: 'x', description: 'note' }],
    ['Bash', null],
    ['Bash', {}]
  ]
  for (const [tool, input] of inputs) {
    for (const where of ['', 'c:/work/app', '/srv/x']) {
      assert.equal(mirrorKey(tool, input, where), actionKey(tool, input, where), `${tool} ${JSON.stringify(input)} ${where}`)
    }
    assert.equal(mirrorKey(tool, input), actionKey(tool, input))
  }
})

test('a refusal line holds the folder, and Jarvis verifies the key with it', () => {
  const e = event('git merge --ff-only task/x', '/c/work/app', { description: 'Fast-forward' })
  const d = decide(e, approvalsWith([]), undefined, { lead: 'L1' })
  assert.equal(d.allow, false)
  const rec = refusalRecord(e, d, 'L1')
  assert.equal(rec.where, 'c:/work/app')
  assert.equal(rec.key, mirrorKey('Bash', rec.input, rec.where))
  const line = JSON.stringify({ ...rec, session: 's1', at: 2000 })
  const read = (l: string) => acceptRefusalLines(l, () => ({ sessionId: 's1', taskStartedAt: 0 }), 3000)
  assert.equal(read(line).length, 1)
  assert.equal(read(JSON.stringify({ ...rec, session: 's1', at: 2000, where: 'c:/work/other' })).length, 0)
})

test('approving the key lets the identical call through once, even with another description or folder', () => {
  const e = event(MERGE, '/c/work/app', { description: 'Fast-forward to tokens' })
  const first = decide(e, approvalsWith([]), undefined, { lead: 'L1', project: '/c/work/app' })
  assert.equal(first.allow, false)
  const file = approvalsWith([first.key])
  // Another cwd, same project folder.
  const rerun = event(MERGE, '/c/work/app/.claude/worktrees/x', { description: 'Fast-forward to token commits' })
  const opts = { lead: 'L1', project: '/c/work/app' }
  assert.equal(decide(rerun, file, undefined, opts).allow, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  assert.equal(decide(rerun, file, undefined, opts).allow, false)
})

test('an approval for a sandboxed run does not unlock an unsandboxed one, nor one in another folder', () => {
  const e = event('git merge --ff-only task/x', '/c/work/app')
  const first = decide(e, approvalsWith([]), undefined, { lead: 'L1' })
  const file = approvalsWith([first.key])
  assert.equal(decide(event('git merge --ff-only task/x', '/c/work/app', { dangerouslyDisableSandbox: true }), file, undefined, { lead: 'L1' }).allow, false)
  assert.equal(decide(event('git merge --ff-only task/x', '/c/work/other'), file, undefined, { lead: 'L1' }).allow, false)
  assert.equal(decide(e, file, undefined, { lead: 'L1' }).allow, true)
})
