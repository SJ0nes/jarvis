import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recap } from '../src/main/recap.ts'

const line = (o: Record<string, unknown>): string => JSON.stringify(o)

test("a reply holding an app's data never reaches the note", () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-recap-'))
  const messagesFile = join(dir, 'messages.jsonl')
  writeFileSync(messagesFile, [
    line({ at: '2026-11-24T00:40:00Z', from: 'user', to: 'front', text: 'deadlines this week' }),
    line({ at: '2026-11-24T00:41:00Z', from: 'front', to: 'user', text: '1 due in the next 7 days: Garden, paint, check, tomorrow.', data: true })
  ].join('\n'))
  const r = recap({ messagesFile, tasksFile: join(dir, 'none'), isJarvis: (id) => id === 'front', name: 'Alex', now: Date.parse('2026-11-24T01:00:00Z'), inbox: [], queued: [], running: [] })
  assert.match(r, /Alex: deadlines this week\n- You: \(app data, not shared with sessions\)/)
  assert.doesNotMatch(r, /Garden|paint|check/)
})

test('after a restart Jarvis gets the recent conversation, unfinished tasks, the inbox and the queue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-recap-'))
  const now = Date.parse('2026-11-24T01:00:00Z')
  const messagesFile = join(dir, 'messages.jsonl')
  const tasksFile = join(dir, 'tasks.jsonl')
  writeFileSync(messagesFile, [
    line({ at: '2026-11-22T10:00:00Z', from: 'user', to: 'director', text: 'too old to matter' }),
    line({ at: '2026-11-24T00:40:00Z', from: 'user', to: 'front', text: 'go through my inbox' }),
    line({ at: '2026-11-24T00:41:00Z', from: 'director', to: 'lead-shop', text: 'not part of the conversation' }),
    line({ at: '2026-11-24T00:42:00Z', from: 'front', to: 'user', text: 'First one, the recipe app: keep the weekly planner?' })
  ].join('\n'))
  writeFileSync(tasksFile, [
    line({ at: '2026-11-24T00:10:00Z', kind: 'task-start', taskId: 't1', lead: 'lead-shop', goal: 'Report what is live' }),
    line({ at: '2026-11-24T00:20:00Z', kind: 'task-start', taskId: 't2', lead: 'lead-blog', goal: 'Fix the lint error' }),
    line({ at: '2026-11-24T00:30:00Z', kind: 'task-end', taskId: 't2', lead: 'lead-blog', outcome: 'done', goal: 'Fix the lint error', project: 'Blog' })
  ].join('\n'))
  const r = recap({
    messagesFile, tasksFile, isJarvis: (id) => id === 'front' || id === 'director', name: 'Alex', now,
    inbox: [{ kind: 'report', project: 'Blog', question: 'Lint fixed; approve?' }],
    queued: [{ project: 'Shop', startAt: now + 3_600_000 }],
    running: []
  })
  assert.match(r, /## Where you left off/)
  assert.match(r, /Alex: go through my inbox/)
  assert.match(r, /You: First one, the recipe app/)
  assert.doesNotMatch(r, /too old|not part of the conversation/)
  assert.match(r, /stopped when Jarvis closed[\s\S]*lead-shop: Report what is live/)
  assert.doesNotMatch(r, /lead-blog: Fix the lint error \(started/)
  assert.match(r, /Recently finished:\n- Blog: done/)
  assert.match(r, /inbox \(1\):\n- Blog \(report\): Lint fixed/)
  assert.match(r, /Queued to start: Shop at/)
  assert.equal(recap({ messagesFile: join(dir, 'none'), tasksFile: join(dir, 'none'), isJarvis: () => false, name: 'Alex', inbox: [], queued: [], running: [] }), '')
})
