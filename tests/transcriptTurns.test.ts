import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { completedTurns, lastReplyEntry, newTurns } from '../src/main/transcript.ts'

const line = (o: object): string => JSON.stringify(o) + '\n'
const prompt = (text: string, uuid: string) => line({ type: 'user', message: { role: 'user', content: text }, uuid })
const said = (text: string, uuid: string) => line({ type: 'assistant', uuid, message: { id: 'm' + uuid, content: [{ type: 'text', text }] } })
const tool = (uuid: string) => line({ type: 'assistant', uuid, message: { id: 'm' + uuid, content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } })
const result = (uuid: string) => line({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } })
const queued = (text: string) => line({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } })
const end = (uuid: string) => line({ type: 'system', subtype: 'stop_hook_summary' }) + line({ type: 'system', subtype: 'turn_duration', uuid })

function file(content: string): string {
  const f = join(mkdtempSync(join(tmpdir(), 'jarvis-turns-')), 't.jsonl')
  writeFileSync(f, content)
  return f
}

test('a half-written turn is not complete, and its reply is not the previous turn text', () => {
  const f = file(prompt('[at the desk] one', 'p1') + said('First answer', 'a1') + end('d1') + prompt('[at the desk] two', 'p2') + tool('a2') + result('r2'))
  const turns = completedTurns(f)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].reply?.text, 'First answer')
  // The old reader offers turn 1's text while turn 2 is still running: the lag bug.
  assert.equal(lastReplyEntry(f)?.text, 'First answer')

  appendFileSync(f, said('Second answer', 'a3') + end('d2'))
  const after = completedTurns(f)
  assert.equal(after.length, 2)
  assert.equal(after[1].key, 'd2')
  assert.equal(after[1].reply?.text, 'Second answer')
})

test('queued messages folded into a turn add prompts', () => {
  const f = file(prompt('[event] quiet', 'p1') + queued('desk one') + said('thinking', 'a1') + queued('desk two') + said('ok', 'a2') + end('d1') + prompt('desk three', 'p2') + said('Done', 'a3') + end('d2'))
  const turns = completedTurns(f)
  assert.deepEqual(turns.map((t) => t.prompts), [3, 1])
  assert.equal(turns[1].reply?.text, 'Done')
})

test('the reply is the last text of the turn, even when it is ok', () => {
  const f = file(prompt('go', 'p1') + said('Working on it', 'a1') + tool('a2') + result('r1') + said('ok', 'a3') + end('d1'))
  assert.equal(completedTurns(f)[0].reply?.text, 'ok')
})

test('an interrupt entry is not a prompt', () => {
  const f = file(
    prompt('go', 'p1') + said('Starting', 'a1') +
    line({ type: 'user', uuid: 'i1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) +
    line({ type: 'user', uuid: 'i2', message: { role: 'user', content: '[Request interrupted by user for tool use]' } }) +
    said('Stopped', 'a2') + end('d1')
  )
  const turns = completedTurns(f)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].prompts, 1)
  assert.equal(turns[0].reply?.text, 'Stopped')
})

test('a prompt while a turn is still open closes that turn, keeping its prompts and last text', () => {
  const f = file(prompt('one', 'p1') + queued('extra') + said('Half done', 'a1') + prompt('two', 'p2') + said('Two', 'a2') + end('d2'))
  const turns = completedTurns(f)
  assert.deepEqual(turns.map((t) => [t.key, t.prompts, t.reply?.text]), [['p1:open', 2, 'Half done'], ['d2', 1, 'Two']])
})

test('meta prompts and entries before the first prompt are ignored; a turn with no text has no reply', () => {
  const f = file(said('stray', 'a0') + end('d0') + line({ type: 'user', isMeta: true, uuid: 'm', message: { role: 'user', content: 'meta' } }) + prompt('hi', 'p1') + tool('a1') + end('d1'))
  const turns = completedTurns(f)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].reply, null)
})

test('only turns after the last one read are new; a lost or missing last turn means only the newest counts', () => {
  const f = file(prompt('a', 'p1') + said('A', 'a1') + end('k1') + prompt('b', 'p2') + said('B', 'a2') + end('k2') + prompt('c', 'p3') + said('C', 'a3') + end('k3'))
  const turns = completedTurns(f)
  assert.deepEqual(newTurns(turns, 'k1').map((t) => t.key), ['k2', 'k3'])
  assert.deepEqual(newTurns(turns, 'k3'), [])
  assert.deepEqual(newTurns(turns, undefined).map((t) => t.key), ['k3'])
  assert.deepEqual(newTurns(turns, 'gone').map((t) => t.key), ['k3'])
})
