import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVoices } from '../src/main/voice.ts'

// Node stands in for both Pythons, and this JavaScript stands in for voice/tts_server.py.
// Mode 'wait' is ready once <kind>.go exists; while <kind>.hold exists, replies wait for <kind>.release.
const SERVER = `
const fs = require('node:fs')
const path = require('node:path')
const root = path.join(__dirname, '..')
const at = (name) => path.join(root, name)
const kind = process.execPath.includes('.venv-kokoro-gpu') ? 'gpu' : 'plain'
fs.appendFileSync(at('starts.log'), kind + ' ' + process.pid + '\\n')
const mode = fs.readFileSync(at(kind + '.mode'), 'utf8')
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const when = (name, then) => {
  if (fs.existsSync(at(name))) return then()
  const timer = setInterval(() => {
    if (!fs.existsSync(at(name))) return
    clearInterval(timer)
    then()
  }, 10)
  // Closing stdin ends the process, whatever it was still waiting for.
  timer.unref()
}
if (mode === 'exit') process.exit(0)
if (mode === 'error') throw new Error('no usable library')
if (mode === 'ok') say({ ready: true, voices: [] })
if (mode === 'wait') when(kind + '.go', () => say({ ready: true, voices: [] }))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(at('asked.log'), kind + '\\n')
  const reply = () => {
    fs.writeFileSync(JSON.parse(line).out, kind)
    say({ ok: true })
  }
  if (!fs.existsSync(at(kind + '.hold'))) return reply()
  const timer = setInterval(() => {
    if (!fs.existsSync(at(kind + '.release'))) return
    clearInterval(timer)
    reply()
  }, 10)
})
`

type Kind = 'gpu' | 'plain'

interface Setup {
  gpu?: 'ok' | 'wait' | 'exit' | 'error' | 'silent' | 'broken'
  plain?: 'ok' | 'wait' | 'exit' | 'silent'
  fp32?: boolean
  int8?: boolean
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 5_000
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${done}`)
    await sleep(20)
  }
}

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

function setup(t: TestContext, { gpu, plain = 'ok', fp32 = true, int8 = true }: Setup) {
  const repo = mkdtempSync(join(tmpdir(), 'jarvis-kokoro-'))
  const models = join(repo, 'voice', 'models')
  mkdirSync(models, { recursive: true })
  writeFileSync(join(repo, 'voice', 'tts_server.py'), SERVER)
  const files = ['voices-v1.0.bin', ...(int8 ? ['kokoro-v1.0.int8.onnx'] : []), ...(fp32 ? ['kokoro-v1.0.onnx'] : [])]
  for (const f of files) writeFileSync(join(models, f), '')
  writeFileSync(join(repo, 'plain.mode'), plain)
  if (gpu) {
    const scripts = join(repo, '.venv-kokoro-gpu', 'Scripts')
    mkdirSync(scripts, { recursive: true })
    const exe = join(scripts, 'python.exe')
    if (gpu === 'broken') writeFileSync(exe, 'not a program')
    else {
      writeFileSync(join(repo, 'gpu.mode'), gpu)
      try {
        linkSync(process.execPath, exe)
      } catch {
        copyFileSync(process.execPath, exe)
      }
    }
  }
  const voices = createVoices(repo, process.execPath)
  t.after(async () => {
    voices.stop()
    await sleep(200)
    rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  const lines = (name: string): string[] => {
    const file = join(repo, name)
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
  }
  const pids = (kind?: Kind): number[] =>
    lines('starts.log')
      .map((l) => l.split(' '))
      .filter(([k]) => !kind || k === kind)
      .map(([, pid]) => Number(pid))
  return {
    voices,
    say: async () => (await voices.speak('Hello.', 'kokoro:bm_george')).toString(),
    /** Which servers started, sorted: two started together log in either order. */
    starts: (): string[] => lines('starts.log').map((l) => l.split(' ')[0]).sort(),
    asked: (): string[] => lines('asked.log'),
    pids,
    flag: (name: `${Kind}.${'go' | 'hold' | 'release'}`): void => writeFileSync(join(repo, name), ''),
    inUse: (kind: Kind) => until(() => voices.pid() !== null && voices.pid() === pids(kind).at(-1))
  }
}

const opts = { timeout: 20_000 }

test('Kokoro moves to the GPU venv when its Python and the fp32 model are there, and closes the other server', opts, async (t) => {
  const k = setup(t, { gpu: 'wait' })
  assert.equal(await k.say(), 'plain')
  k.flag('gpu.go')
  await k.inUse('gpu')
  assert.equal(await k.say(), 'gpu')
  await until(() => !alive(k.pids('plain')[0]))
  assert.deepEqual(k.starts(), ['gpu', 'plain'])
})

test('Kokoro stays in the voice venv without the fp32 model', opts, async (t) => {
  const k = setup(t, { gpu: 'ok', fp32: false })
  assert.equal(await k.say(), 'plain')
  assert.deepEqual(k.starts(), ['plain'])
})

test('Kokoro stays in the voice venv without a GPU venv', opts, async (t) => {
  const k = setup(t, {})
  assert.equal(await k.say(), 'plain')
  assert.deepEqual(k.starts(), ['plain'])
})

test('with only the GPU venv usable, requests wait for it', opts, async (t) => {
  const k = setup(t, { gpu: 'ok', int8: false })
  assert.equal(await k.say(), 'gpu')
  assert.deepEqual(k.starts(), ['gpu'])
})

test('the voice venv answers while the GPU server loads', opts, async (t) => {
  const k = setup(t, { gpu: 'silent' })
  assert.equal(await k.say(), 'plain')
  assert.equal(k.voices.pid(), k.pids('plain')[0])
})

test('a request in flight on the voice venv is still answered at the switch, and replies do not cross', opts, async (t) => {
  const k = setup(t, { gpu: 'wait' })
  k.flag('plain.hold')
  const first = k.say()
  await until(() => k.asked().includes('plain'))
  k.flag('gpu.go')
  await k.inUse('gpu')
  assert.equal(await k.say(), 'gpu')
  assert.ok(alive(k.pids('plain')[0]))
  k.flag('plain.release')
  assert.equal(await first, 'plain')
  await until(() => !alive(k.pids('plain')[0]))
})

for (const gpu of ['exit', 'error', 'broken'] as const) {
  test(`a GPU server that fails before ready (${gpu}) leaves every request to the voice venv for the rest of the run`, opts, async (t) => {
    const warn = t.mock.method(console, 'warn', () => {})
    const k = setup(t, { gpu })
    assert.deepEqual(await Promise.all([k.say(), k.say()]), ['plain', 'plain'])
    await until(() => warn.mock.callCount() === 1)
    const tried = gpu === 'broken' ? [] : ['gpu']
    assert.deepEqual(k.starts(), [...tried, 'plain'])
    k.voices.stop()
    assert.equal(await k.say(), 'plain')
    assert.deepEqual(k.starts(), [...tried, 'plain', 'plain'])
  })
}

test('a GPU server that dies after the switch is replaced by the voice venv and not retried', opts, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const k = setup(t, { gpu: 'ok' })
  await k.say()
  await k.inUse('gpu')
  process.kill(k.pids('gpu')[0])
  await until(() => k.voices.pid() === null)
  assert.equal(await k.say(), 'plain')
  assert.deepEqual(k.starts(), ['gpu', 'plain', 'plain'])
})

test('when only the voice venv server fails, requests wait for the GPU one', opts, async (t) => {
  const k = setup(t, { gpu: 'wait', plain: 'exit' })
  const first = k.say()
  await until(() => k.pids('plain').length === 1 && !alive(k.pids('plain')[0]))
  await sleep(100)
  const second = k.say()
  k.flag('gpu.go')
  assert.deepEqual(await Promise.all([first, second]), ['gpu', 'gpu'])
  assert.deepEqual(k.starts(), ['gpu', 'plain'])
})

test('a request is rejected, not left waiting, when no server gets ready', opts, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const k = setup(t, { gpu: 'exit', plain: 'exit' })
  await assert.rejects(k.say(), /before it was ready/)
  await assert.rejects(k.say(), /before it was ready/)
  assert.deepEqual(k.starts(), ['gpu', 'plain', 'plain'])
})

test('stopping during warm-up ends both servers and starts no other', opts, async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const k = setup(t, { gpu: 'silent', plain: 'silent' })
  const asked = assert.rejects(k.say(), /before it was ready/)
  await until(() => k.pids().length === 2)
  k.voices.stop()
  await asked
  await until(() => !k.pids().some(alive))
  assert.equal(k.voices.pid(), null)
  assert.deepEqual(k.starts(), ['gpu', 'plain'])
  assert.equal(warn.mock.callCount(), 0)
})

test('stopping also ends a voice venv server still finishing a request after the switch', opts, async (t) => {
  const k = setup(t, { gpu: 'wait' })
  k.flag('plain.hold')
  const first = assert.rejects(k.say(), /the voice server stopped/)
  await until(() => k.asked().includes('plain'))
  k.flag('gpu.go')
  await k.inUse('gpu')
  k.voices.stop()
  await first
  await until(() => !k.pids().some(alive))
})
