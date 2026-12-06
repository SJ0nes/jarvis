// The login runner against a fake pty. All CLI output here is made up: the real format is unconfirmed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { LoginStatus } from '../src/main/claudeLogin.ts'
import { createLoginRun, type LoginState } from '../src/main/loginRun.ts'

const LINK ='https://claude.ai/oauth/authorize?code=true&state=made-up'
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

function fake(status: LoginStatus | Error = { loggedIn: true, expiresAt: null }) {
  const spawned: { file: string; args: string[]; cols?: number; env?: Record<string, unknown> }[] = []
  const written: string[] = []
  const changes: LoginState[] = []
  let kills = 0
  let probes = 0
  let data: (d: string) => void = () => {}
  let exit: (e: { exitCode: number }) => void = () => {}
  const run = createLoginRun({
    spawn: (file, args, o) => {
      spawned.push({ file, args, cols: o.cols, env: o.env })
      return {
        write: (d: string) => void written.push(d),
        kill: () => void kills++,
        onData: (f) => void (data = f),
        onExit: (f) => void (exit = f)
      }
    },
    probe: async () => {
      probes++
      if (status instanceof Error) throw status
      return status
    },
    onChange: (s) => void changes.push(s)
  })
  return {
    run,
    spawned,
    written,
    changes,
    kills: () => kills,
    probes: () => probes,
    data: (d: string) => data(d),
    exit: (exitCode = 0) => exit({ exitCode })
  }
}

test('start runs claude auth login in a wide pty', () => {
  const f = fake()
  assert.deepEqual(f.run.state(), { step: 'idle', url: null, reason: null })
  f.run.start()
  assert.equal(f.spawned.length, 1)
  assert.equal(f.spawned[0].file, 'cmd.exe')
  assert.deepEqual(f.spawned[0].args, ['/d', '/c', 'claude', 'auth', 'login'])
  assert.ok(f.spawned[0].cols! >= 1000)
  assert.ok(f.spawned[0].env)
  assert.equal(f.spawned[0].env!.CLAUDE_CODE_CHILD_SESSION, undefined)
  assert.equal(f.run.state().step, 'starting')
  f.run.cancel()
})

test('the URL is found across split chunks with ANSI codes', () => {
  const f = fake()
  f.run.start()
  f.data('\x1b[2J\x1b[1mOpen this:\x1b[0m \x1b[4mhttps://cla')
  f.data('ude.ai/oauth/authorize?code=true\x1b[')
  assert.equal(f.run.state().url, null)
  f.data('39m&state=made-up')
  assert.equal(f.run.state().url, null, 'not taken before its end is seen')
  f.data('\x1b[24m\r\nPaste code: ')
  assert.deepEqual(f.run.state(), { step: 'link', url: LINK, reason: null })
  f.run.cancel()
})

test('a cursor move ends the URL', () => {
  const f = fake()
  f.run.start()
  f.data(`${LINK}\x1b[5;1HPaste code:`)
  assert.equal(f.run.state().url, LINK)
  f.run.cancel()
})

test('an OSC 8 link gives its target', () => {
  for (const end of ['\x07', '\x1b\\']) {
    const f = fake()
    f.run.start()
    f.data(`\x1b]0;title${end}\x1b]8;id=1;${LINK}${end}sign in\x1b]8;;${end}`)
    assert.equal(f.run.state().url, LINK)
    f.run.cancel()
  }
})

test('foreign, plain-http and look-alike hosts are ignored', () => {
  const f = fake()
  f.run.start()
  f.data('https://example.com/a http://claude.ai/a https://claude.ai.example.com/a https://notclaude.ai/a ')
  f.data('https://claude.ai@example.com/a https://example.com/?next=https://claude.ai/a \r\n')
  f.data('\x1b]8;;https://example.com/b\x07x\x1b]8;;\x07\r\n')
  assert.equal(f.run.state().url, null)
  f.data('https://console.anthropic.com/ok\r\n')
  assert.equal(f.run.state().url, 'https://console.anthropic.com/ok')
  f.run.cancel()
})

test('claude.com is accepted, after a lot of other output', () => {
  const f = fake()
  f.run.start()
  f.data('x'.repeat(100_000))
  f.data(' https://claude.com/x\n')
  assert.equal(f.run.state().url, 'https://claude.com/x')
  f.run.cancel()
})

test('the code goes to the pty and never into state or onChange', async () => {
  const f = fake()
  f.run.start()
  f.data(`${LINK}\r\n`)
  assert.equal(f.run.submitCode('  SECRET-made-up#123 \n'), true)
  assert.deepEqual(f.written, ['SECRET-made-up#123\r'])
  f.data('SECRET-made-up#123\r\n')
  f.exit()
  await tick()
  assert.equal(f.run.state().step, 'done')
  assert.ok(!JSON.stringify([f.run.state(), f.changes]).includes('SECRET'))
})

test('bad codes are refused', () => {
  const f = fake()
  assert.equal(f.run.submitCode('abc'), false, 'nothing running')
  f.run.start()
  assert.equal(f.run.submitCode('abc'), false, 'no link yet')
  f.data(`${LINK}\r\n`)
  const before = f.changes.length
  for (const bad of ['', '   ', 'a'.repeat(5000), 'ab\rcd', 'ab\x1b[A', 'ab\x00', 'ab\x7f', 'ab\x9bcd']) assert.equal(f.run.submitCode(bad), false)
  assert.deepEqual(f.written, [])
  assert.equal(f.changes.length, before)
  f.run.cancel()
})

test('a write error stays inside, with a fixed reason', () => {
  const states: LoginState[] = []
  let data: (d: string) => void = () => {}
  const run = createLoginRun({
    spawn: () => ({
      write: (d: string) => {
        throw new Error(`cannot write ${d}`)
      },
      kill: () => {},
      onData: (f) => void (data = f),
      onExit: () => {}
    }),
    probe: async () => ({ loggedIn: false, expiresAt: null }),
    onChange: (s) => void states.push(s)
  })
  run.start()
  data(`${LINK}\r\n`)
  assert.equal(run.submitCode('SECRET'), false)
  assert.equal(run.state().step, 'failed')
  assert.ok(!JSON.stringify(states).includes('SECRET'))
})

test('exit probes: done only when logged in', async () => {
  const cases: [LoginStatus | Error, string][] = [
    [{ loggedIn: true, expiresAt: 1 }, 'done'],
    [{ loggedIn: false, expiresAt: null }, 'failed'],
    [{ na: 'made up' }, 'failed'],
    [new Error('SECRET'), 'failed']
  ]
  for (const [status, step] of cases) {
    const f = fake(status)
    f.run.start()
    f.data(`${LINK}\r\n`)
    f.exit(0)
    assert.equal(f.run.state().step, 'checking')
    await tick()
    assert.equal(f.run.state().step, step)
    assert.equal(f.probes(), 1)
    assert.equal(f.run.state().url, null)
    assert.equal(f.run.state().reason === null, step === 'done')
    assert.ok(!JSON.stringify(f.changes).includes('SECRET'))
  }
})

test('a login process that failed never counts as done, whatever the status says', async () => {
  const f = fake({ loggedIn: true, expiresAt: 1 })
  f.run.start()
  f.data(`${LINK}\r\n`)
  f.exit(1)
  await tick()
  assert.equal(f.run.state().step, 'failed')
  assert.ok(!f.changes.some((c) => c.step === 'done'))
})

test('a second start while running does nothing; a later one starts afresh', async () => {
  const f = fake()
  f.run.start()
  f.run.start()
  f.data(`${LINK}\r\n`)
  f.run.start()
  f.exit()
  f.run.start()
  assert.equal(f.spawned.length, 1)
  await tick()
  f.run.start()
  assert.equal(f.spawned.length, 2)
  assert.deepEqual(f.run.state(), { step: 'starting', url: null, reason: null })
  f.run.cancel()
})

test('cancel kills and goes idle; the late exit is ignored', async () => {
  const f = fake()
  f.run.start()
  f.run.cancel()
  assert.equal(f.kills(), 1)
  f.exit()
  f.data(`${LINK}\r\n`)
  await tick()
  assert.deepEqual(f.run.state(), { step: 'idle', url: null, reason: null })
  assert.equal(f.probes(), 0)
  f.run.cancel()
  assert.equal(f.kills(), 1)
})

test('cancel while checking drops the probe result', async () => {
  const f = fake()
  f.run.start()
  f.exit()
  f.run.cancel()
  await tick()
  assert.equal(f.run.state().step, 'idle')
  assert.equal(f.kills(), 0)
})

test('ten minutes kills and fails', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fake()
  f.run.start()
  t.mock.timers.tick(10 * 60_000 - 1)
  assert.equal(f.kills(), 0)
  t.mock.timers.tick(1)
  assert.equal(f.kills(), 1)
  assert.equal(f.run.state().step, 'failed')
  assert.ok(f.run.state().reason)
  f.exit()
  assert.equal(f.probes(), 0)
})

test('a spawn error fails with a fixed reason', () => {
  const run = createLoginRun({
    spawn: () => {
      throw new Error('SECRET path')
    },
    probe: async () => ({ loggedIn: false, expiresAt: null }),
    onChange: () => {}
  })
  run.start()
  assert.equal(run.state().step, 'failed')
  assert.ok(run.state().reason && !run.state().reason!.includes('SECRET'))
})
