import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const script = join(import.meta.dirname, '..', 'hooks', 'guard.mjs')
const dir = mkdtempSync(join(tmpdir(), 'jarvis-guardaway-'))

function ask(logText: string | null, withEnv = true) {
  const file = join(dir, `log-${Math.random().toString(36).slice(2)}.json`)
  if (logText !== null) writeFileSync(file, logText)
  const env: Record<string, string> = { ...(process.env as Record<string, string>) }
  delete env.JARVIS_RUN_LOG
  if (withEnv) env.JARVIS_RUN_LOG = file
  const event = { tool_name: 'AskUserQuestion', tool_input: { questions: [] }, cwd: 'D:/work/demo' }
  return spawnSync('node', [script], { input: JSON.stringify(event), env, encoding: 'utf8' })
}

test('AskUserQuestion is refused while a run is open', () => {
  const r = ask(JSON.stringify({ version: 1, endedAt: null }))
  assert.equal(r.status, 2)
  assert.match(r.stderr, /nobody can answer/i)
  assert.match(r.stderr, /progress note/i)
})

function call(tool: string, o: { open?: boolean; director?: boolean; lead?: boolean; agent?: boolean } = {}) {
  const { open = true, director = true, lead = false, agent = false } = o
  const file = join(dir, `log-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(file, JSON.stringify({ version: 1, endedAt: open ? null : '2026-01-01T00:00:00Z' }))
  const env: Record<string, string> = { ...(process.env as Record<string, string>), JARVIS_RUN_LOG: file }
  delete env.JARVIS_LEAD
  delete env.JARVIS_DIRECTOR
  if (director) env.JARVIS_DIRECTOR = '1'
  if (lead) env.JARVIS_LEAD = 'lead-demo'
  const event = { tool_name: tool, tool_input: {}, cwd: 'D:/work/demo', ...(agent ? { agent_id: 'helper-1' } : {}) }
  return spawnSync('node', [script], { input: JSON.stringify(event), env, encoding: 'utf8' })
}

test('the Director own push and stop_lead are allowed outright while a run is open', () => {
  for (const tool of ['mcp__jarvis__push', 'mcp__jarvis__stop_lead']) {
    const r = call(tool)
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.equal(out.hookSpecificOutput.permissionDecision, 'allow')
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /user is away/i)
  }
})

test('no allow output for a lead, a helper, no open run, another tool or a non-Director session', () => {
  const cases = [
    call('mcp__jarvis__push', { lead: true }),
    call('mcp__jarvis__push', { agent: true }),
    call('mcp__jarvis__push', { open: false }),
    call('mcp__jarvis__push', { director: false }),
    call('mcp__jarvis__start_lead'),
    call('mcp__jarvis__push_all')
  ]
  for (const r of cases) {
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, '')
  }
})

test('AskUserQuestion behaves as before when no run is open', () => {
  const closed = ask(JSON.stringify({ version: 1, endedAt: '2026-01-01T00:00:00Z' }))
  const none = ask(null, false)
  assert.doesNotMatch(closed.stderr, /nobody can answer/i)
  assert.doesNotMatch(none.stderr, /nobody can answer/i)
  assert.equal(closed.status, none.status)
})
