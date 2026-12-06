import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const script = join(import.meta.dirname, '..', 'hooks', 'guard.mjs')
const dir = mkdtempSync(join(tmpdir(), 'jarvis-guardpark-'))

function refused(logText: string | null) {
  const file = join(dir, `log-${Math.random().toString(36).slice(2)}.json`)
  if (logText !== null) writeFileSync(file, logText)
  const env: Record<string, string> = { ...(process.env as Record<string, string>) }
  delete env.JARVIS_RUN_LOG
  delete env.JARVIS_LEAD
  delete env.JARVIS_DIRECTOR
  if (logText !== null) env.JARVIS_RUN_LOG = file
  const event = { tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: 'D:/work/demo' }
  return spawnSync('node', [script], { input: JSON.stringify(event), env, encoding: 'utf8' })
}

test('a refusal while a run is open says it is parked and to go on', () => {
  const r = refused(JSON.stringify({ version: 1, endedAt: null }))
  assert.equal(r.status, 2)
  assert.match(r.stderr, /parked for them/i)
  assert.match(r.stderr, /do not wait/i)
  assert.match(r.stderr, /identical action will be let through/i)
})

test('the parked sentence is added only when the refusal has a key', () => {
  const open = JSON.stringify({ version: 1, endedAt: null })
  const file = join(dir, `log-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(file, open)
  const env: Record<string, string> = { ...(process.env as Record<string, string>), JARVIS_RUN_LOG: file }
  // A lead's push is refused with no key: nothing can unlock it, so nothing is parked.
  env.JARVIS_LEAD = 'lead-demo'
  const keyless = spawnSync('node', [script], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: 'D:/work/demo' }), env, encoding: 'utf8' })
  const keyed = refused(open)
  assert.equal(keyed.status, 2)
  assert.match(keyed.stderr, /parked for them/i)
  assert.equal(keyless.status, 2)
  assert.match(keyless.stderr, /Leads never push/)
  assert.doesNotMatch(keyless.stderr, /parked/i)
})

test('a refusal with no open run is unchanged, same exit code', () => {
  const none = refused(null)
  const closed = refused(JSON.stringify({ version: 1, endedAt: '2026-01-01T00:00:00Z' }))
  assert.equal(none.status, 2)
  assert.equal(closed.status, 2)
  assert.doesNotMatch(none.stderr, /parked/i)
  assert.equal(closed.stderr, none.stderr)
  const open = refused(JSON.stringify({ version: 1, endedAt: null }))
  assert.ok(open.stderr.startsWith(none.stderr))
})
