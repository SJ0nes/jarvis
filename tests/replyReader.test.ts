import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReplyReader } from '../src/main/replyReader.ts'

const dir = mkdtempSync(join(tmpdir(), 'jarvis-reply-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

let files = 0
/** A fake transcript written line by line, with a reader wired to it and an injected sleep. */
function setup(onSleep: (n: number) => void = () => {}, busy: () => boolean = () => false) {
  const file = join(dir, `t${files++}.jsonl`)
  writeFileSync(file, '')
  const add = (o: object): void => appendFileSync(file, JSON.stringify(o) + '\n')
  const said: string[] = []
  const emitted: string[] = []
  const logs: string[] = []
  let sleeps = 0
  const reader = createReplyReader({
    transcriptOf: () => file,
    sleep: async () => {
      sleeps++
      onSleep(sleeps)
    },
    onTurn: (_id, reply) => {
      if (reply) {
        emitted.push(reply.text)
        said.push(reply.key)
      }
    },
    alreadySaid: (_id, key) => said.includes(key),
    busy,
    log: (l) => logs.push(l),
  })
  return {
    add,
    emitted,
    logs,
    reader,
    sleeps: () => sleeps,
    prompt: (n: string) => add({ type: 'user', uuid: `p${n}`, message: { role: 'user', content: `question ${n}` } }),
    reply: (n: string) => add({ type: 'assistant', uuid: `a${n}`, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] } }),
    marker: (n: string) => add({ type: 'system', subtype: 'turn_duration', uuid: `m${n}` }),
  }
}

test('a Stop that arrives before its turn marker never leaves the reader one turn behind', async () => {
  // The sleep hook appends whichever marker is pending, as Claude Code does a few hundred ms after the Stop.
  let pending: (() => void) | null = null
  const s = setup(() => {
    pending?.()
    pending = null
  })
  // T1: a normal turn, read after its marker.
  s.prompt('1'); s.reply('1'); s.marker('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])

  // T2: the Stop is never reported, so there is no read for it.
  s.prompt('2'); s.reply('2'); s.marker('2')

  // T3: the read runs before the marker; the marker lands during the first sleep.
  s.prompt('3'); s.reply('3')
  pending = () => s.marker('3')
  s.emitted.length = 0
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 2', 'answer 3'])

  // T4 and T5: each read emits only its own turn.
  for (const n of ['4', '5']) {
    s.prompt(n); s.reply(n)
    pending = () => s.marker(n)
    s.emitted.length = 0
    await s.reader.read('x')
    assert.deepEqual(s.emitted, [`answer ${n}`])
  }
})

test('a duplicate read with nothing new emits nothing and does not wait', async () => {
  const s = setup()
  s.prompt('1'); s.reply('1'); s.marker('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
  const before = s.sleeps()
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
  assert.equal(s.sleeps(), before)
})

test('with no turn marker ever, the last reply is emitted once as the fallback', async () => {
  const s = setup()
  s.prompt('1'); s.reply('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
  assert.equal(s.sleeps(), 80)
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
})

test('a late Stop for a read turn does not send the half-written reply of a newer turn that is still running', async () => {
  const s = setup(() => {}, () => true)
  s.prompt('1'); s.reply('1'); s.marker('1')
  await s.reader.read('x')
  s.prompt('2'); s.reply('2')
  s.emitted.length = 0
  await s.reader.read('x')
  assert.deepEqual(s.emitted, [])
})

test('a read that emitted a turn while a newer turn runs returns at once instead of polling', async () => {
  const s = setup(() => {}, () => true)
  s.prompt('1'); s.reply('1'); s.marker('1')
  s.prompt('2'); s.reply('2')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
  assert.ok(s.sleeps() <= 1, `slept ${s.sleeps()} times`)
})

test('the fallback followed by the late marker does not send the turn twice', async () => {
  const s = setup()
  s.prompt('1'); s.reply('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
  s.marker('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
})

test('a prompt arriving while polling: the earlier turn is emitted, the new one when it closes in the window', async () => {
  const s = setup((n) => {
    if (n === 1) {
      s.marker('1')
      s.prompt('2')
      s.reply('2')
    }
    if (n === 4) s.marker('2')
  })
  s.prompt('1'); s.reply('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1', 'answer 2'])
})

test('a prompt arriving while polling whose turn stays open emits nothing partial', async () => {
  const s = setup((n) => {
    if (n === 1) {
      s.marker('1')
      s.prompt('2')
      s.reply('2')
    }
  })
  s.prompt('1'); s.reply('1')
  await s.reader.read('x')
  assert.deepEqual(s.emitted, ['answer 1'])
  assert.equal(s.sleeps(), 80)
})
