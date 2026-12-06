import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { completedTurns, lastReplies, lastReplyEntry, leadReplyText, LEAD_PART_CHARS, replyParts } from '../src/main/transcript.ts'
import { createReplyReader } from '../src/main/replyReader.ts'
import { keepDirectorReply } from '../src/main/frontPlanView.ts'

const line = (o: object): string => JSON.stringify(o) + '\n'
const prompt = (text: string, uuid: string) => line({ type: 'user', message: { role: 'user', content: text }, uuid })
const said = (text: string, uuid: string) => line({ type: 'assistant', uuid, message: { id: 'm' + uuid, content: [{ type: 'text', text }] } })
const end = (uuid: string) => line({ type: 'system', subtype: 'turn_duration', uuid })

function file(content: string): string {
  const f = join(mkdtempSync(join(tmpdir(), 'jarvis-cut-')), 't.jsonl')
  writeFileSync(f, content)
  return f
}

test('completedTurns and lastReplyEntry return a 5,000-character reply whole', () => {
  const text = 'a'.repeat(5000)
  const f = file(prompt('go', 'p1') + said(text, 'a1') + end('d1'))
  assert.equal(completedTurns(f)[0].reply?.text, text)
  assert.equal(lastReplyEntry(f)?.text, text)
})

test('createReplyReader hands onTurn the whole 5,000-character reply', async () => {
  const text = 'b'.repeat(5000)
  const f = file(prompt('go', 'p1') + said(text, 'a1') + end('d1'))
  const got: string[] = []
  const reader = createReplyReader({
    transcriptOf: () => f,
    sleep: async () => undefined,
    onTurn: (_id, reply) => got.push(reply?.text ?? ''),
    alreadySaid: () => false,
    busy: () => false,
    log: () => undefined
  })
  await reader.read('x')
  assert.deepEqual(got, [text])
})

test('replyParts joins back exactly, with newlines, sentences only, and no spaces', () => {
  const size = 100
  const withNewlines = Array.from({ length: 40 }, (_, i) => `line number ${i} here`).join('\n')
  const sentences = 'This is a sentence. '.repeat(40)
  const solid = 'x'.repeat(555)
  for (const t of [withNewlines, sentences, solid, '  lead  \n\n  ' + withNewlines + '  ']) {
    const parts = replyParts(t, size)
    assert.equal(parts.join(''), t)
    for (const p of parts) assert.ok(p.length <= size)
  }
  assert.deepEqual(replyParts('short', size), ['short'])
  assert.deepEqual(replyParts('y'.repeat(size), size), ['y'.repeat(size)])
})

test('replyParts cuts after a sentence end in the window second half, never mid-sentence', () => {
  const size = 100
  const text = 'a'.repeat(70) + '. ' + 'b'.repeat(200)
  const parts = replyParts(text, size)
  assert.equal(parts[0], 'a'.repeat(70) + '. ')
  assert.equal(parts.join(''), text)
  const nl = 'a'.repeat(60) + '. ' + 'c'.repeat(10) + '\n' + 'd'.repeat(200)
  assert.equal(replyParts(nl, size)[0], 'a'.repeat(60) + '. ' + 'c'.repeat(10) + '\n')
  const sp = 'a'.repeat(70) + ' ' + 'b'.repeat(200)
  assert.equal(replyParts(sp, size)[0], 'a'.repeat(70) + ' ')
})

test('leadReplyText, for a 50,000-character newest reply', () => {
  const big = 'Sentence number one is here. '.repeat(Math.ceil(50_000 / 29)).slice(0, 50_000)
  const parts = replyParts(big)
  const k = parts.length
  assert.ok(k >= 3)
  const first = leadReplyText([big])
  const left = big.length - parts[0].length
  assert.equal(first, parts[0] + `\n[part 1 of ${k}: ${left} more characters not shown; read_lead with part=2 reads on]`)
  const read: string[] = []
  for (let p = 1; p <= k; p++) {
    const out = leadReplyText(['older', big], p)
    const head = `[part ${p} of ${k} of the last reply]\n`
    assert.ok(out.startsWith(head))
    read.push(parts[p - 1])
    const rest = big.length - read.join('').length
    const tail = p < k ? `\n[${rest} more characters; read_lead with part=${p + 1} reads on]` : '\n[end of the last reply]'
    assert.equal(out, head + parts[p - 1] + tail)
  }
  assert.equal(read.join(''), big)
  assert.equal(leadReplyText([big], k + 1), `The last reply has only ${k} part(s).`)
})

test('leadReplyText: older long reply, short replies, none', () => {
  const big = 'z'.repeat(30_000)
  const out = leadReplyText([big, 'short'])
  const parts = replyParts(big)
  const note = `\n[part 1 of ${parts.length}: ${big.length - parts[0].length} more characters not shown; only the newest reply can be read in parts]`
  assert.equal(out, `${parts[0]}${note}\n---\nshort`)
  assert.equal(leadReplyText(['one', 'two']), 'one\n---\ntwo')
  assert.equal(leadReplyText([]), '(no reply yet)')
  assert.equal(LEAD_PART_CHARS, 20_000)
})

test('keepDirectorReply marks a long text as cut and leaves a short one alone', () => {
  const long = keepDirectorReply([], { at: 1, text: 'q'.repeat(900) })[0].text
  assert.equal(long, 'q'.repeat(600) + ' [cut]')
  assert.equal(keepDirectorReply([], { at: 1, text: 'short' })[0].text, 'short')
})

test('lastReplies still cuts at 1500 with [cut]', () => {
  const f = file(prompt('go', 'p1') + said('m'.repeat(2000), 'a1') + end('d1'))
  assert.equal(lastReplies(f)[0], 'm'.repeat(1500) + ' [cut]')
})
