import test from 'node:test'
import assert from 'node:assert/strict'
import { discordParts, Notifier, type Transport } from '../src/main/discord.ts'

const MARK = /\n\(\d+\/\d+\)$/
const unmark = (parts: string[]): string => parts.map((p) => p.replace(MARK, '')).join('')

function longText(): string {
  const paras: string[] = []
  for (let i = 0; paras.join('\n').length < 5000; i++) {
    paras.push(`Paragraph ${i}. This is a sentence about the work. Another one follows here! And a question?\nA second line in it.`)
  }
  return paras.join('\n').slice(0, 5000)
}

test('discordParts: 5,000 characters come out in parts that join back to the whole, each within 2,000', () => {
  const text = longText()
  assert.equal(text.length, 5000)
  const parts = discordParts(text)
  assert.ok(parts.length >= 3)
  for (const p of parts) assert.ok(p.length <= 2000, `part of ${p.length}`)
  parts.forEach((p, i) => assert.ok(p.endsWith(`\n(${i + 1}/${parts.length})`)))
  assert.equal(unmark(parts), text.split('\n').map((l) => l.trim()).filter(Boolean).join('\n'))
})

test('discordParts: a short text is one part with no marker, and empty text gives none', () => {
  assert.deepEqual(discordParts('Alert: hello there.'), ['Alert: hello there.'])
  assert.deepEqual(discordParts('  \n '), [])
})

test('discordParts: one 4,000-character line with no spaces is split, not cut with an ellipsis', () => {
  const line = 'é'.repeat(4000)
  const parts = discordParts(line)
  assert.ok(parts.length >= 3)
  for (const p of parts) assert.ok(p.length <= 2000)
  assert.equal(unmark(parts), line)
  assert.ok(!parts.some((p) => p.includes('…')))
})

test('discordParts: secrets are still hidden', () => {
  const parts = discordParts(`token: hunter2 ${'word '.repeat(600)}`)
  assert.ok(!parts.join('').includes('hunter2'))
})

function notifier() {
  let time = 1_000_000
  const sent: string[] = []
  const transport: Transport = {
    async whoAmI() { return { username: 'JarvisBot' } },
    async openDm() { return '222222222222222222' },
    async send(_c, content) { sent.push(content) }
  }
  const n = new Notifier({
    transport: () => transport,
    userId: () => '111111111111111111',
    enabled: () => true,
    hasToken: () => true,
    now: () => time,
    setTimer: () => 1,
    clearTimer: () => undefined
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  return { n, sent, settle, tick: (ms: number) => { time += ms } }
}

test('sendNow: a long message goes out as ordered parts', async () => {
  const h = notifier()
  assert.deepEqual(await h.n.sendNow(longText()), { ok: true })
  assert.ok(h.sent.length >= 3)
  h.sent.forEach((p, i) => assert.ok(p.length <= 2000 && p.endsWith(`\n(${i + 1}/${h.sent.length})`)))
})

test('reply: a long message is sent whole in parts, and one that would pass the limit is sent in none', async () => {
  const h = notifier()
  h.n.reply(longText())
  await h.settle()
  const first = h.sent.length
  assert.ok(first >= 3)
  for (let i = 0; i < 2; i++) { h.n.reply(longText()); await h.settle() }
  const afterThree = h.sent.length
  assert.equal(afterThree, first * 3)
  // The rolling minute holds about 10; another long message would pass it, so none of it goes.
  for (let i = 0; i < 3; i++) { h.n.reply(longText()); await h.settle() }
  assert.ok(h.sent.length <= 10)
  const before = h.sent.length
  h.n.reply(longText())
  await h.settle()
  assert.equal(h.sent.length, before)
  h.tick(61_000)
  h.n.reply('short')
  await h.settle()
  assert.equal(h.sent[h.sent.length - 1], 'short')
})
