import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recentActivity, shortModel, subAgents } from '../src/main/leadinfo.ts'

const assistant = (id: string, model: string, tokens: number, content: unknown[] = []): string =>
  JSON.stringify({ type: 'assistant', timestamp: '2026-11-24T00:10:00.000Z', message: { id, model, usage: { input_tokens: tokens, cache_creation_input_tokens: 0, output_tokens: 0 }, content } })

test("a lead's sub-agents are listed with task, model, status and tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lead-'))
  const t = join(dir, 'abc.jsonl')
  writeFileSync(t, '')
  const sub = join(dir, 'abc', 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'agent-one.jsonl'), [assistant('m1', 'claude-haiku-5-5', 1000), assistant('m1', 'claude-haiku-5-5', 1000), assistant('m2', 'claude-haiku-5-5', 500)].join('\n'))
  writeFileSync(join(sub, 'agent-one.meta.json'), JSON.stringify({ description: 'Find the login code', agentType: 'Explore', model: 'claude-haiku-5-5', finished: true }))
  writeFileSync(join(sub, 'agent-two.jsonl'), assistant('m3', 'claude-sonnet-5-5', 4000))
  const list = subAgents(t)
  assert.equal(list.length, 2)
  const one = list.find((s) => s.id === 'one')!
  assert.deepEqual([one.task, one.type, one.model, one.status, one.tokens], ['Find the login code', 'Explore', 'haiku', 'done', 1500])
  const two = list.find((s) => s.id === 'two')!
  assert.deepEqual([two.task, two.model, two.status, two.tokens], ['n/a (NO-DESCRIPTION)', 'sonnet', 'working', 4000])
  assert.equal(subAgents(t, Date.now() + 10 * 60_000).find((s) => s.id === 'two')!.status, 'quiet')
  assert.deepEqual(subAgents(join(dir, 'none.jsonl')), [])
})

test('recent activity lists tool calls, newest first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-act-'))
  const t = join(dir, 'x.jsonl')
  writeFileSync(t, [
    assistant('a', 'claude-sonnet-5-5', 1, [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }]),
    assistant('b', 'claude-sonnet-5-5', 1, [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Agent', input: { description: 'Review the diff' } }])
  ].join('\n'))
  assert.deepEqual(recentActivity(t).map((a) => a.text), ['Agent: Review the diff', 'Bash: npm test'])
  assert.equal(shortModel('claude-opus-5-5'), 'opus')
})
