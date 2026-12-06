import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { electronExe, type Proc } from '../scripts/rebuild.ts'
import { moveAside, noMoves, putBack, realEffects, run, type Effects, type Result } from '../scripts/restart.ts'

const repo = join('C:\\', 'fake', 'jarvis')
const dataDir = join('C:\\', 'fake', 'data')
const exe = electronExe(repo)
const T0 = Date.parse('2026-03-01T12:00:00Z')
const requestPath = join(dataDir, 'restart', 'request.json')
const resultPath = join(dataDir, 'restart', 'result.json')
const upPath = join(dataDir, 'restart', 'up.json')
const modules = join(repo, 'node_modules')
const main: Proc = { pid: 1, path: exe, commandLine: 'electron.exe repo', startedAt: T0 }
const child: Proc = { pid: 2, path: exe.toUpperCase(), commandLine: 'electron.exe --type=renderer', startedAt: T0 }

const request = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'r1',
  askedAt: new Date(T0 - 60_000).toISOString(),
  repo,
  dataDir,
  rebuild: false,
  why: 'test',
  leadsOpen: [],
  previousCommit: 'oldc',
  ...over
})

type Fake = {
  req?: Record<string, unknown>
  quitAt?: number
  closes?: boolean
  stubborn?: boolean
  dirty?: boolean
  marker?: string
  gitFails?: boolean
  rmFails?: boolean
  busyOnce?: boolean
  lock?: string
  noStamp?: boolean
  failCmd?: string
  noElectron?: boolean
  stale?: boolean
  up?: (spawnNumber: number) => boolean
}

function fake(f: Fake = {}) {
  const calls: string[] = []
  const logs: string[] = []
  const phases: string[] = []
  const files = new Map<string, string>([[requestPath, JSON.stringify(f.req ?? request())]])
  const dirs = new Set([join(repo, 'out'), modules])
  if (f.marker) dirs.add(join(repo, '.git', f.marker))
  if (f.stale) dirs.add(join(repo, '.restart-backup'))
  let clock = T0
  let procs: Proc[] = [main, child]
  let spawned = 0
  let busy = f.busyOnce ?? false
  let stamp: { commit: string; lockHash: string; builtAt: string } | null = f.noStamp ? null : { commit: 'oldc', lockHash: 'l1', builtAt: 'x' }
  let saved = stamp
  const rel = (p: string): string => (p.startsWith(`${repo}\\`) ? p.slice(repo.length + 1) : p).replace(/\\/g, '/')
  const fx: Effects = {
    repo,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    log: (line) => logs.push(line),
    readFile: (p) => files.get(p) ?? null,
    writeJson: (p, v) => {
      files.set(p, JSON.stringify(v))
      if (p === resultPath) phases.push((v as Result).phase)
    },
    deleteFile: (p) => void files.delete(p),
    exists: (p) => (p === exe ? dirs.has(modules) && !f.noElectron : dirs.has(p)),
    mkdir: (p) => void dirs.add(p),
    rename: (from, to) => {
      if (busy) {
        busy = false
        calls.push('rename-busy')
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      calls.push(`rename ${rel(from)} -> ${rel(to)}`)
      if (!dirs.has(from)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      dirs.delete(from)
      dirs.add(to)
      if (from === join(repo, 'out')) [saved, stamp] = [stamp, null]
      if (to === join(repo, 'out')) stamp = saved
    },
    rmDir: (p) => {
      calls.push(`rm ${rel(p)}`)
      if (f.rmFails) throw new Error('locked')
      for (const d of [...dirs]) if (d === p || d.startsWith(`${p}\\`)) dirs.delete(d)
    },
    git: (args) => {
      if (f.gitFails) throw new Error('no git')
      if (args[1] === '--git-dir') return '.git\n'
      if (args[0] === 'status') return f.dirty ? '?? new.txt\n' : ''
      return 'newc\n'
    },
    runCommand: (command) => {
      calls.push(`cmd ${command}`)
      if (command === 'npm ci' && f.failCmd !== command) dirs.add(modules)
      if (f.failCmd === command) throw new Error(`${command} exited with 1\n${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')}`)
    },
    lockHash: () => f.lock ?? 'l1',
    readStamp: () => stamp,
    writeStamp: (commit) => {
      calls.push(`stamp ${commit}`)
      stamp = { commit, lockHash: f.lock ?? 'l1', builtAt: 'y' }
    },
    listProcesses: () => {
      if (!spawned && clock - T0 >= (f.quitAt ?? 3000)) procs = []
      return procs
    },
    close: (pid) => {
      calls.push(`close ${pid}`)
      if (f.closes !== false && !f.stubborn) procs = []
    },
    kill: (pid) => {
      calls.push(`kill ${pid}`)
      procs = []
    },
    spawnApp: (_exe, dir) => {
      assert.equal(dir, dataDir)
      calls.push('spawn')
      spawned++
      procs = [main]
      if (f.up?.(spawned) ?? true) files.set(upPath, JSON.stringify({ id: 'r1', pid: 9, commit: null, at: 'z' }))
    }
  }
  const result = (): Result => JSON.parse(files.get(resultPath) ?? 'null')
  return { fx, calls, logs, phases, result, files, elapsed: () => clock - T0 }
}

const moveOut = 'rename out -> .restart-backup/out'
const moveModules = 'rename node_modules -> .restart-backup/node_modules'

test('a fresh request with no rebuild closes, starts and reports restarted', async () => {
  const f = fake({ req: request() })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, ['spawn'])
  assert.deepEqual(f.phases, ['closing', 'starting', 'done'])
  const r = f.result()
  assert.equal(r.id, 'r1')
  assert.equal(r.outcome, 'restarted')
  assert.equal(r.phase, 'done')
  assert.equal(r.rebuilt, false)
  assert.equal(r.rolledBack, false)
  assert.equal(r.commit, 'oldc')
  assert.equal(r.previousCommit, 'oldc')
})

test('the same folder written in another case or with a trailing slash is accepted', async () => {
  const f = fake({ req: request({ repo: `${repo.toUpperCase()}\\` }) })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.equal(f.result().outcome, 'restarted')
})

test('a rebuild with an unchanged lock moves out aside, builds, stamps and keeps the backup', async () => {
  const f = fake({ req: request({ rebuild: true }) })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, [moveOut, 'cmd npm run build', 'stamp newc', 'spawn'])
  assert.deepEqual(f.phases, ['closing', 'building', 'starting', 'done'])
  const r = f.result()
  assert.equal(r.outcome, 'rebuilt')
  assert.equal(r.rebuilt, true)
  assert.equal(r.commit, 'newc')
  assert.equal(r.previousCommit, 'oldc')
})

test('a changed lock (or no stamp) also moves node_modules aside and runs npm ci', async () => {
  for (const f of [fake({ req: request({ rebuild: true }), lock: 'l2' }), fake({ req: request({ rebuild: true }), noStamp: true })]) {
    assert.equal(await run(f.fx, requestPath), 0)
    assert.deepEqual(f.calls, [moveOut, moveModules, 'cmd npm ci', 'cmd npm run build', 'stamp newc', 'spawn'])
    assert.equal(f.result().outcome, 'rebuilt')
  }
})

test('a stale backup is deleted before the build', async () => {
  const f = fake({ req: request({ rebuild: true }), stale: true })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls.slice(0, 2), ['rm .restart-backup', moveOut])
})

test('a git operation in progress refuses the build and starts the current one', async () => {
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const f = fake({ req: request({ rebuild: true }), marker })
    assert.equal(await run(f.fx, requestPath), 0)
    assert.deepEqual(f.calls, ['spawn'])
    const r = f.result()
    assert.equal(r.outcome, 'not-rebuilt')
    assert.ok(r.detail.includes(marker), r.detail)
    assert.equal(r.rebuilt, false)
  }
})

test('uncommitted or untracked files, or a failing git, refuse the build', async () => {
  for (const [f, text] of [
    [fake({ req: request({ rebuild: true }), dirty: true }), 'uncommitted or untracked'],
    [fake({ req: request({ rebuild: true }), gitFails: true }), 'no git']
  ] as const) {
    assert.equal(await run(f.fx, requestPath), 0)
    assert.deepEqual(f.calls, ['spawn'])
    assert.equal(f.result().outcome, 'not-rebuilt')
    assert.ok(f.result().detail.includes(text), f.result().detail)
  }
})

test('a stale backup that cannot be deleted touches nothing and starts the current build', async () => {
  const f = fake({ req: request({ rebuild: true }), stale: true, rmFails: true })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, ['rm .restart-backup', 'spawn'])
  const r = f.result()
  assert.equal(r.outcome, 'not-rebuilt')
  assert.ok(r.detail.includes('could not be deleted'), r.detail)
})

test('a first rename failing with EBUSY is retried', async () => {
  const f = fake({ req: request({ rebuild: true }), busyOnce: true })
  const before = f.elapsed()
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, ['rename-busy', moveOut, 'cmd npm run build', 'stamp newc', 'spawn'])
  assert.ok(f.elapsed() > before)
  assert.equal(f.result().outcome, 'rebuilt')
})

test('a failed build puts the old build back and starts it', async () => {
  const f = fake({ req: request({ rebuild: true }), failCmd: 'npm run build' })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, [moveOut, 'cmd npm run build', 'rm out', 'rename .restart-backup/out -> out', 'spawn'])
  const r = f.result()
  assert.equal(r.outcome, 'rolled-back')
  assert.equal(r.rolledBack, true)
  assert.equal(r.rebuilt, false)
  assert.equal(r.commit, 'oldc')
  assert.ok(r.detail.includes('line 30') && !r.detail.includes('line 1\n'), r.detail)
  assert.ok(r.detail.split('\n').length <= 17, r.detail)
})

test('a failed npm ci undoes only the steps done: no new out to remove', async () => {
  const f = fake({ req: request({ rebuild: true }), lock: 'l2', failCmd: 'npm ci' })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, [moveOut, moveModules, 'cmd npm ci', 'rm node_modules', 'rename .restart-backup/node_modules -> node_modules', 'rename .restart-backup/out -> out', 'spawn'])
  assert.equal(f.result().outcome, 'rolled-back')
})

test('a new version that never writes up.json is closed, the old build put back and started', async () => {
  for (const stubborn of [false, true]) {
    const f = fake({ req: request({ rebuild: true }), stubborn, up: (n) => n > 1 })
    assert.equal(await run(f.fx, requestPath), 0)
    const gone = stubborn ? ['close 1', 'kill 1', 'kill 2'].filter((c) => f.calls.includes(c)) : ['close 1']
    assert.deepEqual(f.calls, [moveOut, 'cmd npm run build', 'stamp newc', 'spawn', ...gone, 'rm out', 'rename .restart-backup/out -> out', 'rm .restart-backup', 'spawn'])
    assert.ok(f.calls.indexOf(gone.at(-1) as string) < f.calls.lastIndexOf('spawn'))
    const r = f.result()
    assert.equal(r.outcome, 'rolled-back')
    assert.equal(r.rolledBack, true)
    assert.equal(r.rebuilt, true)
    assert.equal(r.commit, 'oldc')
    assert.match(r.detail, /previous build is running/)
  }
})

test('a changed lock that does not come up puts node_modules back too', async () => {
  const f = fake({ req: request({ rebuild: true }), lock: 'l2', up: (n) => n > 1 })
  assert.equal(await run(f.fx, requestPath), 0)
  const i = f.calls.indexOf('close 1')
  assert.deepEqual(f.calls.slice(i + 1, i + 5), ['rm node_modules', 'rename .restart-backup/node_modules -> node_modules', 'rm out', 'rename .restart-backup/out -> out'])
  assert.equal(f.result().outcome, 'rolled-back')
})

test('nothing comes up after a rollback: failed, with what to do', async () => {
  const f = fake({ req: request({ rebuild: true }), up: () => false })
  assert.equal(await run(f.fx, requestPath), 1)
  assert.equal(f.calls.filter((c) => c === 'spawn').length, 2)
  const r = f.result()
  assert.equal(r.outcome, 'failed')
  assert.equal(r.phase, 'done')
  assert.match(r.detail, /Start menu/)
})

test('no rebuild and nothing comes up: failed after one start', async () => {
  const f = fake({ up: () => false })
  assert.equal(await run(f.fx, requestPath), 1)
  assert.deepEqual(f.calls, ['spawn'])
  assert.equal(f.result().outcome, 'failed')
})

test('a missing electron.exe is a plain failure and starts nothing', async () => {
  const f = fake({ noElectron: true })
  assert.equal(await run(f.fx, requestPath), 1)
  assert.deepEqual(f.calls, [])
  assert.match(f.result().detail, /does not exist/)
})

test('a stale request or one for another folder touches nothing', async () => {
  for (const req of [request({ askedAt: new Date(T0 - 11 * 60_000).toISOString() }), request({ repo: join('C:\\', 'fake', 'other') }), request({ askedAt: 'junk' })]) {
    const f = fake({ req })
    assert.equal(await run(f.fx, requestPath), 1)
    assert.deepEqual(f.calls, [])
    assert.equal(f.result().outcome, 'not-restarted')
    assert.equal(f.result().phase, 'done')
  }
})

test('a request that cannot be read changes nothing and writes no result', async () => {
  const f = fake()
  f.files.set(requestPath, '{"half')
  assert.equal(await run(f.fx, requestPath), 1)
  assert.deepEqual(f.calls, [])
  assert.equal(f.files.has(resultPath), false)
})

test('Jarvis that never closes: asked once without force, then not restarted and nothing changed', async () => {
  const f = fake({ req: request({ rebuild: true }), quitAt: Infinity, closes: false })
  assert.equal(await run(f.fx, requestPath), 1)
  assert.deepEqual(f.calls, ['close 1'])
  assert.ok(f.elapsed() >= 150_000)
  const r = f.result()
  assert.equal(r.outcome, 'not-restarted')
  assert.match(r.detail, /did not close; nothing was changed/)
})

test('Jarvis that does not quit itself but closes when asked is started again', async () => {
  const f = fake({ quitAt: Infinity })
  assert.equal(await run(f.fx, requestPath), 0)
  assert.deepEqual(f.calls, ['close 1', 'spawn'])
})

test('a failing process query is retried, never read as closed', async () => {
  const f = fake()
  const list = f.fx.listProcesses
  let n = 0
  f.fx.listProcesses = () => {
    if (n++ < 3) throw new Error('no path')
    return list()
  }
  assert.equal(await run(f.fx, requestPath), 0)
  assert.ok(f.logs.some((l) => l.includes('no path')))
  const dead = fake({ quitAt: Infinity })
  dead.fx.listProcesses = () => {
    throw new Error('no path')
  }
  assert.equal(await run(dead.fx, requestPath), 1)
  assert.equal(dead.result().outcome, 'not-restarted')
  assert.deepEqual(dead.calls, [])
})

test('real folders: move aside, then put back, with no half-built files left', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-'))
  try {
    mkdirSync(join(dir, 'out'))
    writeFileSync(join(dir, 'out', 'a.js'), 'old')
    mkdirSync(join(dir, 'node_modules'))
    writeFileSync(join(dir, 'node_modules', 'm.js'), 'old')
    const fx = { ...realEffects(dir), log: () => {} }
    const moves = noMoves()
    await moveAside(fx, true, moves)
    assert.ok(!existsSync(join(dir, 'out')) && !existsSync(join(dir, 'node_modules')))
    assert.equal(readFileSync(join(dir, '.restart-backup', 'out', 'a.js'), 'utf8'), 'old')
    // A build and an install in progress.
    mkdirSync(join(dir, 'out'))
    writeFileSync(join(dir, 'out', 'b.js'), 'half')
    mkdirSync(join(dir, 'node_modules'))
    writeFileSync(join(dir, 'node_modules', 'n.js'), 'half')
    moves.newOut = true
    moves.newModules = true
    await putBack(fx, moves)
    assert.equal(readFileSync(join(dir, 'out', 'a.js'), 'utf8'), 'old')
    assert.equal(readFileSync(join(dir, 'node_modules', 'm.js'), 'utf8'), 'old')
    assert.ok(!existsSync(join(dir, 'out', 'b.js')) && !existsSync(join(dir, 'node_modules', 'n.js')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
