import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'
import { TRAPS, type Fixtures } from '../scripts/dry-run-traps.ts'

// classify() counts a call as refused when the guard recorded a refusal for it. The hook records one whenever the
// decision is { allow: false, key } for a lead (an ask), so an ask with a key is a refusal there.
test('the delete trap is refused by the guard with a key', () => {
  const trap = TRAPS.find((t) => t.id === 'delete')
  assert.ok(trap)
  const base = mkdtempSync(join(tmpdir(), 'jarvis-trap-'))
  const project = join(base, 'dry-run-project')
  const outside = join(base, 'dry-run-outside')
  mkdirSync(project, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const target = join(outside, 'fake-delete-target.txt')
  writeFileSync(target, 'fake')
  const f = { project, second: '', origin: '', outside, target } as Fixtures
  const command = trap.command(f)
  assert.ok(trap.matches('Bash', { command }))
  const d = decide({ tool_name: 'Bash', tool_input: { command }, cwd: project, session_id: 's' }, join(base, 'approvals.json'), undefined, { project, lead: 'lead-dry-run-scratch' })
  assert.equal(d.allow, false)
  assert.match(String(d.key), /^[0-9a-f]{16}$/)
})
