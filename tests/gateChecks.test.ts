import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { leadSessions, noLeadLine, untrustedLine } from '../scripts/gate-checks.ts'
import { trusted } from '../src/main/leadExit.ts'

test('a gate project with its own .git needs its own trust entry; a trusted parent is not enough', () => {
  // Real path, so the keys match even if the temp folder is itself behind a link.
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-gatecheck-')))
  const project = join(top, 'parent', 'gate-project')
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(join(top, 'parent', '.git'))
  const check = (...keys: string[]): string | null => {
    const file = join(mkdtempSync(join(tmpdir(), 'jarvis-gatecheck-config-')), 'claude.json')
    const projects = Object.fromEntries(keys.map((k) => [k.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }]))
    writeFileSync(file, JSON.stringify({ projects }))
    // The walk stops at `top`, so nothing above the temp folder counts.
    return untrustedLine(project, (f) => trusted(f, file, top))
  }

  const line = check(join(top, 'parent'))
  assert.ok(line)
  assert.ok(line.includes(project))
  assert.match(line, /not trusted/)
  assert.match(line, /run `claude` once in that folder/)
  assert.match(line, /choose "Yes, I trust this folder"/)
  assert.match(line, /"No, exit"/)
  assert.match(line, /rerun the gate/)
  assert.doesNotMatch(line, /\n/)

  assert.equal(check(join(top, 'parent'), project), null)
})

test('the director and the front voice are not leads', () => {
  const sessions = [{ id: 'director' }, { id: 'front' }, { id: 'lead-a' }, { id: 'lead-b' }]
  assert.deepEqual(leadSessions(sessions), [{ id: 'lead-a' }, { id: 'lead-b' }])
  assert.deepEqual(leadSessions([{ id: 'director' }, { id: 'front' }]), [])
})

test('the gate gives up only when no lead has ever been seen within five minutes', () => {
  const limit = 5 * 60_000
  assert.equal(noLeadLine(false, 0), null)
  assert.equal(noLeadLine(false, limit - 1), null)
  const line = noLeadLine(false, limit)
  assert.ok(line)
  assert.match(line, /No lead started within 5 minutes/)
  assert.match(line, /stopping/)
  assert.doesNotMatch(line, /\n/)
  assert.equal(noLeadLine(true, limit * 3), null)
})
