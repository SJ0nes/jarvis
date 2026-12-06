import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { backupOut, electronExe, jarvisProcesses, openTasks, run, type Effects, type Proc } from '../scripts/rebuild.ts'

const repo = join('X:', 'jarvis')
const exe = electronExe(repo)
const started = Date.parse('2026-01-02T00:00:00Z')
const main: Proc = { pid: 1, path: exe.toUpperCase(), commandLine: 'electron.exe repo', startedAt: started }
const child: Proc = { pid: 2, path: exe, commandLine: 'electron.exe --type=renderer', startedAt: started }

const rec = (kind: string, taskId: string, at = '2026-01-02T01:00:00Z'): string =>
  JSON.stringify({ at, kind, taskId, lead: `lead-${taskId}`, goal: `goal ${taskId}\nmore` }) + '\n'

type Fake = { running?: boolean; tasks?: string | null | Error; answer?: string | null; fail?: string; stays?: boolean }

function fake(f: Fake = {}): { fx: Effects; calls: string[]; logs: string[]; stamps: string[] } {
  const stamps: string[] = []
  const calls: string[] = []
  const logs: string[] = []
  let procs = (f.running ?? true) ? [main, child] : []
  let clock = 0
  const step = (name: string): void => {
    calls.push(name)
    if (f.fail === name) throw new Error('boom')
  }
  const fx: Effects = {
    repo,
    env: { APPDATA: 'X:\\data' },
    listProcesses: () => {
      if (f.fail === 'list') throw new Error('boom')
      return procs
    },
    readTasks: () => {
      if (f.tasks instanceof Error) throw f.tasks
      return f.tasks ?? null
    },
    close: (pid) => {
      step(`close ${pid}`)
      if (!f.stays) procs = []
    },
    runCommand: step,
    backup: () => {
      step('backup')
      return { restore: () => step('restore'), discard: () => step('discard') }
    },
    commit: () => {
      if (f.fail === 'commit') throw new Error('no git')
      return 'abc123'
    },
    writeStamp: (commit) => void stamps.push(commit),
    spawnApp: () => {
      step('spawn')
      if (f.fail !== 'no window') procs = [main]
    },
    ask: async () => {
      calls.push('ask')
      return f.answer ?? null
    },
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    log: (line) => logs.push(line)
  }
  return { fx, calls, logs, stamps }
}

const all = ['close 1', 'npm install', 'backup', 'npm run build', 'discard', 'spawn']

test('open tasks: ended, older than the process, retasked and extended', () => {
  const text =
    rec('task-start', 'old', '2026-01-01T00:00:00Z') +
    rec('task-start', 'ended') +
    rec('task-end', 'ended') +
    rec('task-start', 'first') +
    rec('task-end', 'first') +
    rec('task-start', 'second') +
    rec('task-extend', 'second') +
    '{"half'
  assert.deepEqual(openTasks(text, started).map((t) => t.taskId), ['second'])
  assert.throws(() => openTasks('{"half\n' + rec('task-start', 'a'), started))
})

test('open tasks: a queued goal is open until it ends or is dropped', () => {
  const ids = (text: string): string[] => openTasks(text, started).map((t) => t.taskId)
  const waiting = rec('task-start', 'first') + rec('task-queued', 'second') + rec('task-end', 'first')
  assert.deepEqual(ids(waiting), ['second'])
  assert.deepEqual(ids(waiting + rec('task-dropped', 'second')), [])
  assert.deepEqual(ids(waiting + rec('task-start', 'second')), ['second'])
  assert.deepEqual(ids(waiting + rec('task-start', 'second') + rec('task-end', 'second')), [])
  assert.deepEqual(ids(rec('task-queued', 'old', '2026-01-01T00:00:00Z')), [])
})

test('a failing process query during the close wait is retried, never read as closed', async () => {
  for (const failures of [3, Infinity]) {
    const f = fake()
    const list = f.fx.listProcesses
    let queries = 0
    f.fx.listProcesses = () => {
      // The first query is the one before the close.
      const n = queries++
      if (n > 0 && n <= failures) throw new Error(`no path ${n}`)
      return list()
    }
    const ok = failures !== Infinity
    assert.equal(await run(f.fx), ok ? 0 : 1)
    assert.deepEqual(f.calls, ok ? all : ['close 1'])
    // At the deadline it is the last query's error that is reported.
    if (!ok) assert.ok(f.logs.at(-1)?.startsWith(`FAILED at "close": no path ${queries - 1}\n`), String(f.logs.at(-1)))
  }
})

test('main processes are those without --type=, in this repo only', () => {
  const other: Proc = { ...main, pid: 3, path: join('X:', 'other', 'electron.exe') }
  const found = jarvisProcesses([main, child, other], exe)
  assert.deepEqual(found.all.map((p) => p.pid), [1, 2])
  assert.deepEqual(found.main.map((p) => p.pid), [1])
})

test('steps run in order; a stopped Jarvis skips the close', async () => {
  const a = fake()
  assert.equal(await run(a.fx), 0)
  assert.deepEqual(a.calls, all)
  const b = fake({ running: false })
  assert.equal(await run(b.fx), 0)
  assert.deepEqual(b.calls, all.slice(1))
})

test('open or unknown tasks close nothing without a yes', async () => {
  for (const tasks of [rec('task-start', 'a'), new Error('locked'), 'junk\n']) {
    for (const answer of [null, '', 'y', 'no']) {
      const f = fake({ tasks, answer })
      assert.equal(await run(f.fx), 1)
      assert.deepEqual(f.calls, ['ask'])
    }
  }
  const yes = fake({ tasks: rec('task-start', 'a'), answer: 'yes' })
  assert.equal(await run(yes.fx), 0)
  assert.deepEqual(yes.calls, ['ask', ...all])
  assert.match(yes.logs[0], /lead-a: goal a$/)
})

test('each failure names its step and does not reopen', async () => {
  const cases: [Fake, string][] = [
    [{ fail: 'list' }, 'close'],
    [{ stays: true }, 'close'],
    [{ fail: 'npm install' }, 'npm install'],
    [{ fail: 'backup' }, 'npm run build'],
    [{ fail: 'npm run build' }, 'npm run build'],
    [{ fail: 'spawn' }, 'reopen'],
    [{ fail: 'no window', running: false }, 'reopen']
  ]
  for (const [f, name] of cases) {
    const { fx, calls, logs } = fake(f)
    assert.equal(await run(fx), 1)
    assert.ok(logs.at(-1)?.startsWith(`FAILED at "${name}"`), String(logs.at(-1)))
    if (name !== 'reopen') assert.ok(!calls.includes('spawn'))
    if (name === 'close') assert.ok(!calls.includes('npm install'))
    assert.equal(calls.includes('restore'), f.fail === 'npm run build')
  }
})

test('a successful build is stamped with the commit; a git failure skips the stamp and says so', async () => {
  const ok = fake()
  assert.equal(await run(ok.fx), 0)
  assert.deepEqual(ok.stamps, ['abc123'])
  const noGit = fake({ fail: 'commit' })
  assert.equal(await run(noGit.fx), 0)
  assert.deepEqual(noGit.stamps, [])
  assert.ok(noGit.logs.some((l) => l.includes('no build stamp was written') && l.includes('no git')))
  const failed = fake({ fail: 'npm run build' })
  await run(failed.fx)
  assert.deepEqual(failed.stamps, [])
})

test('refuses inside a Claude session', async () => {
  const f = fake()
  f.fx.env.CLAUDECODE = '1'
  assert.equal(await run(f.fx), 1)
  assert.deepEqual(f.calls, [])
})

test('restore puts the previous out/ back with no half-built files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rebuild-'))
  try {
    mkdirSync(join(dir, 'out'))
    writeFileSync(join(dir, 'out', 'a.js'), 'old')
    const backup = backupOut(dir)
    writeFileSync(join(dir, 'out', 'a.js'), 'half')
    writeFileSync(join(dir, 'out', 'b.js'), 'half')
    backup.restore()
    assert.equal(readFileSync(join(dir, 'out', 'a.js'), 'utf8'), 'old')
    assert.ok(!existsSync(join(dir, 'out', 'b.js')))
    assert.ok(!existsSync(join(dir, 'out-previous')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
