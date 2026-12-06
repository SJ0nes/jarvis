import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reviewRequest, wordingDigest } from '../src/main/wording.ts'
import { lastReplyEntry } from '../src/main/transcript.ts'

const line = (o: Record<string, unknown>): string => JSON.stringify(o)

test('the weekly digest pairs each task with what was asked and how it went', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-wording-'))
  const messagesFile = join(dir, 'm.jsonl')
  const tasksFile = join(dir, 't.jsonl')
  writeFileSync(messagesFile, [
    line({ at: '2026-11-24T10:00:00Z', from: 'user', to: 'front', text: 'carry on with the recipe app' }),
    line({ at: '2026-11-24T10:01:00Z', from: 'director', to: 'lead-shop', text: 'Goal from Jarvis: ...' })
  ].join('\n'))
  writeFileSync(tasksFile, [
    line({ at: '2026-11-24T10:02:00Z', kind: 'task-start', taskId: 't1', lead: 'lead-shop', goal: 'Finish phase one', estimate: { minutes: 60, tokens: 1500000 }, model: 'sonnet', effort: 'medium' }),
    line({ at: '2026-11-24T10:20:00Z', kind: 'task-near-budget', taskId: 't1', lead: 'lead-shop', what: 'tokens' }),
    line({ at: '2026-11-24T10:30:00Z', kind: 'task-end', taskId: 't1', lead: 'lead-shop', outcome: 'redirected', used: { minutes: 28, tokens: 90000 } })
  ].join('\n'))
  const d = wordingDigest({ messagesFile, tasksFile, sinceMs: Date.parse('2026-11-23T00:00:00Z'), isJarvis: (id) => id === 'front' || id === 'director', name: 'Alex' })
  assert.match(d, /1\. lead-shop \(sonnet, medium\) — redirected; estimated 60 min \/ 1500000 tokens, used 28 min \/ 90000 tokens; near tokens budget/)
  assert.match(d, /Alex said: "carry on with the recipe app"/)
  assert.match(d, /goal to the lead: "Finish phase one"/)
  assert.match(reviewRequest(d, 'Alex'), /file_report[\s\S]*1\. lead-shop/)
  assert.equal(wordingDigest({ messagesFile, tasksFile, sinceMs: Date.parse('2026-11-25T00:00:00Z'), isJarvis: () => true, name: 'Alex' }), '')
})

test('the same words twice are two replies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-reply-'))
  const t = join(dir, 'x.jsonl')
  const reply = (uuid: string): string => line({ type: 'assistant', uuid, message: { id: uuid, content: [{ type: 'text', text: 'Done.' }] } })
  writeFileSync(t, reply('a'))
  const first = lastReplyEntry(t)
  writeFileSync(t, [reply('a'), reply('b')].join('\n'))
  const second = lastReplyEntry(t)
  assert.equal(first?.text, second?.text)
  assert.notEqual(first?.key, second?.key)
})
