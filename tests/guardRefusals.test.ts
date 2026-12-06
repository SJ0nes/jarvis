import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, describeAction, refusalLogFile } from '../hooks/guard.mjs'

const script = join(import.meta.dirname, '..', 'hooks', 'guard.mjs')
// A merge asks with a key (a lead's push is refused outright, with no key, so it is not logged).
const refusedCommand = ['git', 'merge', 'feature'].join(' ')
const refusedEvent = { tool_name: 'Bash', tool_input: { command: refusedCommand }, session_id: 's1' }

function run(env: Record<string, string>, ev: unknown = refusedEvent) {
  const clean = { ...process.env }
  delete clean.JARVIS_LEAD
  delete clean.JARVIS_APPROVALS
  return spawnSync(process.execPath, [script], { input: JSON.stringify(ev), encoding: 'utf8', env: { ...clean, ...env } })
}

test('a refusal returns its key and reason, and no near flag without a grant', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ref-'))
  const d = decide(refusedEvent, join(dir, 'approvals.json'), undefined, {})
  assert.equal(d.allow, false)
  assert.match(d.key, /^[0-9a-f]{16}$/)
  assert.ok(d.reason)
  assert.equal(d.hint, undefined)
  assert.ok(!d.near)
})

test('describeAction is one line of at most 200 characters', () => {
  const a = describeAction('Bash', { command: 'echo a\nrm out\r\nb\u0007c' })
  assert.ok([...a].every((c) => c.charCodeAt(0) >= 32))
  assert.ok(a.startsWith('Bash: echo a'))
  assert.ok(describeAction('Bash', { command: 'x'.repeat(500) }).length <= 200)
  assert.equal(describeAction('mcp__claude-in-chrome__navigate', { url: 'https://example.com/a' }), 'mcp__claude-in-chrome__navigate: navigate to https://example.com/a')
  assert.equal(describeAction('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Click Buy' }), 'mcp__claude-in-chrome__computer: left_click (the lead says: Click Buy)')
  // Only exact tool names get special wording, and no input key is hidden.
  assert.equal(describeAction('x_navigate', { url: 'https://example.com/a', extra: 1 }), 'x_navigate {"url":"https://example.com/a","extra":1}')
  assert.equal(describeAction('Bash', { command: 'ls', description: 'list' }), 'Bash: ls {"description":"list"}')
  assert.match(describeAction('Write', { file_path: 'a\nb' }), /^Write \{.*\}$/)
  assert.ok(describeAction('Write', { text: 'y'.repeat(900) }).length <= 200)
})

test('guard describeAction shows line breaks and marks control or invisible characters', () => {
  const ch = (n: number): string => String.fromCharCode(n)
  assert.equal(describeAction('Bash', { command: 'echo a\necho b\r\necho c' }), 'Bash: echo a ' + ch(0x23ce) + ' echo b ' + ch(0x23ce) + ' echo c')
  assert.match(describeAction('Bash', { command: `ls ${ch(0x202e)}-la` }), /shown in part/)
  assert.match(describeAction('Bash', { command: `ls ${ch(0x200b)}-la` }), /shown in part/)
  assert.match(describeAction('Bash', { command: 'a\u0007b' }), /shown in part/)
  for (const n of [0xad, 0x61c, 0x180e, 0x2060, 0x206f, 0x115f, 0x1160, 0x3164, 0xffa0, 0xfe0f, 0x2028, 0xe0001, 0xe0041, 0xe007f, 0xe0100, 0xe01ef]) {
    const d = describeAction('Bash', { command: `ls ${String.fromCodePoint(n)}-la` })
    assert.match(d, /shown in part/, n.toString(16))
    assert.ok(!d.includes(String.fromCodePoint(n)))
  }
  assert.match(describeAction('Bash', { command: 'echo a ' + ch(0x23ce) + ' echo b' }), /shown in part/)
  assert.equal(describeAction('Bash', { command: 'echo\ta' }), 'Bash: echo a')
  assert.doesNotMatch(describeAction('Bash', { command: 'npm test' }), /shown in part/)
})

test('the guard script logs a lead refusal as one JSON line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ref-'))
  const approvals = join(dir, 'approvals.json')
  const r = run({ JARVIS_LEAD: 'lead-x', JARVIS_APPROVALS: approvals })
  assert.equal(r.status, 2)
  const lines = readFileSync(refusalLogFile(approvals), 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  const rec = JSON.parse(lines[0])
  assert.equal(rec.lead, 'lead-x')
  assert.equal(rec.session, 's1')
  assert.equal(rec.tool, 'Bash')
  assert.match(rec.key, /^[0-9a-f]{16}$/)
  assert.match(rec.what, /^Bash: git /)
  assert.equal(typeof rec.at, 'number')
})

test('a session that is not a lead logs nothing, and an allowed action logs nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ref-'))
  const approvals = join(dir, 'approvals.json')
  assert.equal(run({ JARVIS_APPROVALS: approvals }).status, 2)
  assert.equal(run({ JARVIS_LEAD: 'lead-x', JARVIS_APPROVALS: approvals }, { tool_name: 'Bash', tool_input: { command: 'git status' } }).status, 0)
  assert.equal(existsSync(refusalLogFile(approvals)), false)
})

test('a refusal still exits 2 with its message when the log cannot be written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ref-'))
  const r = run({ JARVIS_LEAD: 'lead-x', JARVIS_APPROVALS: join(dir, 'no-such-folder', 'approvals.json') })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /always asks the user/)
})
