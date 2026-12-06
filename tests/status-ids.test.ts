import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StatusUpdate } from '../src/shared/types.ts'
import { claudeHookSettings, startStatusService, track } from '../src/main/status.ts'

// The first real gate run stalled because hooks for "director" and "lead-…" were refused (404): the copied
// endpoint only accepted numbered ids such as p1, p2.
test("hooks posted for Jarvis's named sessions reach the status service", async () => {
  const updates: StatusUpdate[] = []
  await startStatusService((u) => updates.push(u))
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ids-'))
  for (const id of ['director', 'lead-jarvis-scratch']) {
    track(id, 'hooks')
    const settings = JSON.parse(readFileSync(claudeHookSettings(dir, id), 'utf8'))
    const url = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/hook\/[\w-]+)/.exec(settings.hooks.SessionStart[0].hooks[0].command)![1]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' }) })
    assert.equal(r.status, 204)
    assert.equal(updates.filter((u) => u.id === id).at(-1)?.status, 'working')
  }
})
