import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { helperNudges, helperProgress, STALL_MS } from '../src/main/helperProgress.ts'

const call = (name: string, input: unknown): string => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } }) + '\n'
const fresh = (): string => {
  const f = join(mkdtempSync(join(tmpdir(), 'hp-')), 'agent-a.jsonl')
  writeFileSync(f, '')
  return f
}

test('counts tool calls and bytes added since the last look, and reads a partial last line next time', () => {
  const f = fresh()
  const p = helperProgress()
  const a = call('Read', { p: 1 }) + call('Bash', { c: 'ls' })
  appendFileSync(f, a)
  const first = p.look('k', f, 0)
  assert.equal(first.calls, 2)
  assert.equal(first.bytes, Buffer.byteLength(a))
  const second = p.look('k', f, 1000)
  assert.deepEqual([second.calls, second.bytes], [0, 0])
  const whole = call('Edit', { f: 'x' })
  appendFileSync(f, whole.slice(0, 20))
  const part = p.look('k', f, 2000)
  assert.deepEqual([part.calls, part.bytes], [0, 20])
  appendFileSync(f, whole.slice(20))
  const rest = p.look('k', f, 3000)
  assert.deepEqual([rest.calls, rest.bytes], [1, Buffer.byteLength(whole) - 20])
})

test('three identical calls in a row are a loop, told once; a different call resets', () => {
  const f = fresh()
  const p = helperProgress()
  appendFileSync(f, call('Bash', { c: 'x' }) + call('Bash', { c: 'x' }))
  assert.equal(p.look('k', f, 0).loop, null)
  appendFileSync(f, call('Bash', { c: 'x' }))
  assert.equal(p.look('k', f, 1000).loop, 'Bash')
  appendFileSync(f, call('Bash', { c: 'x' }))
  assert.equal(p.look('k', f, 2000).loop, null)
  appendFileSync(f, call('Bash', { c: 'y' }) + call('Bash', { c: 'x' }) + call('Bash', { c: 'x' }))
  assert.equal(p.look('k', f, 3000).loop, null)
  appendFileSync(f, call('Bash', { c: 'x' }))
  assert.equal(p.look('k', f, 4000).loop, 'Bash')
})

test('no growth for 5 minutes is one stall; growth re-arms it', () => {
  const f = fresh()
  const p = helperProgress()
  appendFileSync(f, call('Read', {}))
  assert.equal(p.look('k', f, 0).stalledMin, null)
  assert.equal(p.look('k', f, STALL_MS - 1).stalledMin, null)
  assert.equal(p.look('k', f, STALL_MS).stalledMin, 5)
  assert.equal(p.look('k', f, STALL_MS * 2).stalledMin, null)
  appendFileSync(f, 'x')
  assert.equal(p.look('k', f, STALL_MS * 2 + 1000).stalledMin, null)
  assert.equal(p.look('k', f, STALL_MS * 3 + 1000).stalledMin, 5)
})

test('nudges name the task, skip finished helpers, and keep each helper apart', () => {
  const a = fresh()
  const b = fresh()
  const p = helperProgress()
  appendFileSync(a, call('Grep', { q: 1 }).repeat(3))
  const helpers = [
    { id: 'a', task: 'Find it', file: a, finished: false },
    { id: 'b', task: 'Other', file: b, finished: true }
  ]
  const n = helperNudges(p, 'lead', helpers, 0)
  assert.equal(n.length, 1)
  assert.equal(n[0]!.kind, 'subagent-loop')
  assert.equal(
    n[0]!.text,
    '[Jarvis check-in] Your sub-agent "Find it" has made the same Grep call 3 times in a row and may be looping. Check on it: let it carry on, give it a nudge, or stop it, and note what you decided in docs/progress.md.'
  )
  assert.equal(helperNudges(p, 'lead', helpers, 1000).length, 0)
  const s = helperNudges(p, 'lead', helpers, STALL_MS + 1000)
  assert.equal(s.length, 1)
  assert.equal(s[0]!.kind, 'subagent-stalled')
  assert.match(s[0]!.text, /"Find it" has added nothing to its transcript for 5 minutes and has not finished/)
})
