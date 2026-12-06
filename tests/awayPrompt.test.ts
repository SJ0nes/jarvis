import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { withAwayPrompt } from '../src/main/awaySettings.ts'

const script = join(import.meta.dirname, '..', 'hooks', 'awayPrompt.mjs')
const dir = mkdtempSync(join(tmpdir(), 'jarvis-away-'))

function run(logText: string | null, env: Record<string, string> = {}) {
  const file = join(dir, `log-${Math.random().toString(36).slice(2)}.json`)
  if (logText !== null) writeFileSync(file, logText)
  const e: Record<string, string> = { ...(process.env as Record<string, string>), ...env }
  delete e.JARVIS_RUN_LOG
  if (!('NOENV' in env)) e.JARVIS_RUN_LOG = file
  return spawnSync('node', [script], { input: JSON.stringify({ tool_name: 'Bash' }), env: e, encoding: 'utf8' })
}

test('an open run turns a prompt into a deny with a message', () => {
  const r = run(JSON.stringify({ version: 1, endedAt: null }))
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.equal(out.hookSpecificOutput.hookEventName, 'PermissionRequest')
  assert.equal(out.hookSpecificOutput.decision.behavior, 'deny')
  assert.match(out.hookSpecificOutput.decision.message, /away/i)
  assert.match(out.hookSpecificOutput.decision.message, /refused/i)
})

test('no open run leaves the prompt alone', () => {
  for (const text of [JSON.stringify({ version: 1, endedAt: '2026-01-01T00:00:00Z' }), JSON.stringify({ version: 2, endedAt: null }), 'not json', null]) {
    const r = run(text)
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('no env variable leaves the prompt alone', () => {
  const r = run(JSON.stringify({ version: 1, endedAt: null }), { NOENV: '1' })
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
})

test('withAwayPrompt adds the env and the PermissionRequest hook', () => {
  const s = withAwayPrompt({ hooks: { PreToolUse: [] } as Record<string, unknown[]>, env: { A: 'b' } }, 'D:/work/run-log.json', 'D:/work/hooks/awayPrompt.mjs')
  assert.equal(s.env.JARVIS_RUN_LOG, 'D:/work/run-log.json')
  assert.equal(s.env.A, 'b')
  assert.deepEqual(s.hooks.PermissionRequest, [{ matcher: '*', hooks: [{ type: 'command', command: 'node "D:/work/hooks/awayPrompt.mjs"', timeout: 10 }] }])
})
