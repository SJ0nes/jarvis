import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRestarter,
  findNode,
  heavyInUse,
  idleLeads,
  launchRestart,
  mainGit,
  markReported,
  markUp,
  needsRebuild,
  readHead,
  restartBlockers,
  restartReport,
  takeRestartNote,
  type Exec,
  type Head,
  type Plan,
  type Snapshot
} from '../src/main/restart.ts'

const calm = (over: Partial<Snapshot> = {}): Snapshot => ({
  leads: [],
  queuedDue: [],
  openRun: null,
  inFlight: [],
  heavyRuns: 0,
  mainGit: { midMerge: null, dirty: [] },
  ...over
})
const lead = (over = {}) => ({ name: 'alpha', midTurn: false, helpers: 0, unsent: false, openTask: false, ...over })
const tmp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-restart-'))
const stamp = { commit: 'a'.repeat(40), lockHash: 'h1', builtAt: '2026-01-01T00:00:00.000Z' }

// ---------- blockers ----------

test('a calm snapshot has no blockers, and a dirty main alone is not one', () => {
  assert.deepEqual(restartBlockers(calm()), [])
  assert.deepEqual(restartBlockers(calm({ mainGit: { midMerge: null, dirty: ['a.ts'] } })), [])
})

test('each thing that must finish first is named in one line', () => {
  const one = (s: Partial<Snapshot>, re: RegExp): void => {
    const b = restartBlockers(calm(s))
    assert.equal(b.length, 1, JSON.stringify(b))
    assert.match(b[0], re)
  }
  one({ leads: [lead({ midTurn: true })] }, /alpha.*middle of a turn/)
  one({ leads: [lead({ helpers: 2 })] }, /alpha.*2 helpers/)
  one({ leads: [lead({ unsent: true })] }, /alpha.*not confirmed sent/)
  one({ queuedDue: [{ id: 'q', project: 'proj', startAt: 1 }] }, /queued start for proj/)
  one({ openRun: {} }, /unattended run is open/)
  one({ openRun: 'bad json' }, /could not read the unattended run state/)
  one({ inFlight: ['a merge of lead X'] }, /a merge of lead X is in flight/)
  one({ heavyRuns: 1 }, /1 build or check is running/)
  one({ heavyRuns: null }, /could not tell whether a build or check is running/)
  one({ mainGit: { midMerge: 'rebase', dirty: [] } }, /middle of a rebase/)
  one({ mainGit: { error: 'boom' } }, /boom/)
})

test('idleLeads names open tasks that are not mid-turn', () => {
  const s = calm({ leads: [lead({ name: 'a', openTask: true }), lead({ name: 'b', openTask: true, midTurn: true }), lead({ name: 'c' })] })
  assert.deepEqual(idleLeads(s), ['a'])
})

test('needsRebuild: no stamp, or a different commit or lock hash', () => {
  const head = { commit: stamp.commit, lockHash: 'h1' }
  assert.equal(needsRebuild(null, head), true)
  assert.equal(needsRebuild(stamp, head), false)
  assert.equal(needsRebuild(stamp, { ...head, commit: 'b' }), true)
  assert.equal(needsRebuild(stamp, { ...head, lockHash: 'h2' }), true)
})

// ---------- git, slots, node ----------

test('mainGit reads a real repository: clean, dirty with untracked, and mid-merge', async () => {
  const d = tmp()
  const exec: Exec = async (cwd, args) => {
    try {
      return { ok: true, out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), err: '' }
    } catch (e) {
      return { ok: false, out: '', err: String((e as { stderr?: unknown }).stderr ?? e) }
    }
  }
  try {
    execFileSync('git', ['init', '-q'], { cwd: d })
    assert.deepEqual(await mainGit(d, exec), { midMerge: null, dirty: [] })
    writeFileSync(join(d, 'new.txt'), 'x')
    assert.deepEqual(await mainGit(d, exec), { midMerge: null, dirty: ['new.txt'] })
    writeFileSync(join(d, '.git', 'MERGE_HEAD'), 'abc')
    assert.equal(((await mainGit(d, exec)) as { midMerge: string }).midMerge, 'merge')
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('mainGit with a fake exec: every marker is seen, and an error comes back as {error}', async () => {
  const d = tmp()
  const fake: Exec = async (_cwd, args) => (args[0] === 'rev-parse' ? { ok: true, out: '.git\n', err: '' } : { ok: true, out: ' M a.ts\n?? b.ts\n', err: '' })
  try {
    mkdirSync(join(d, '.git'))
    for (const [file, name] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase']]) {
      writeFileSync(join(d, '.git', file), '')
      assert.deepEqual(await mainGit(d, fake), { midMerge: name, dirty: ['a.ts', 'b.ts'] })
      rmSync(join(d, '.git', file))
    }
    assert.deepEqual(await mainGit(d, async () => ({ ok: false, out: '', err: 'fatal: not a git repository\n' })), { error: 'fatal: not a git repository' })
    assert.deepEqual(await mainGit(d, async () => { throw new Error('spawn failed') }), { error: 'spawn failed' })
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('readHead reads the commit, the lock hash and the stamp, and gives null for what it cannot read', () => {
  const repo = mkdtempSync(join(tmpdir(), 'jarvis-head-'))
  try {
    assert.deepEqual(readHead(repo, () => { throw new Error('no git') }), { commit: null, lockHash: null, stamp: null })
    writeFileSync(join(repo, 'package-lock.json'), 'lock')
    mkdirSync(join(repo, 'out'))
    writeFileSync(join(repo, 'out', 'build-stamp.json'), '{bad')
    const bad = readHead(repo, () => 'abc123\n')
    assert.equal(bad.commit, 'abc123')
    assert.match(bad.lockHash ?? '', /^[0-9a-f]{64}$/)
    assert.equal(bad.stamp, null)
    const good = { commit: 'abc123', lockHash: bad.lockHash as string, builtAt: '2026-01-01T00:00:00Z' }
    writeFileSync(join(repo, 'out', 'build-stamp.json'), JSON.stringify(good))
    assert.deepEqual(readHead(repo, () => 'abc123').stamp, good)
    assert.equal(needsRebuild(good, readHead(repo, () => 'abc123')), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('heavyInUse counts held slots and gives null when a probe cannot tell', async () => {
  const seen: string[] = []
  const held = new Set(['1', '3'])
  const n = await heavyInUse(3, async (p) => {
    seen.push(p)
    return held.has(p.slice(-1))
  })
  assert.equal(n, 2)
  assert.ok(seen.every((p, i) => p.endsWith(`jarvis-heavy-${i + 1}`)))
  assert.equal(await heavyInUse(3, async (p) => (p.endsWith('2') ? null : false)), null)
  assert.equal(await heavyInUse(2, async () => { throw new Error('x') }), null)
})

test('findNode finds node.exe on PATH, honouring PATHEXT, else null', () => {
  const d = tmp()
  try {
    assert.equal(findNode({ PATH: d, PATHEXT: '.EXE' }), null)
    writeFileSync(join(d, 'node.exe'), '')
    assert.equal(findNode({ Path: `C:\\nowhere;${d}`, PATHEXT: '.CMD;.EXE' }), join(d, 'node.exe'))
    assert.equal(findNode({}), null)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

// ---------- the restarter ----------

function rig(opts: { snap?: Snapshot | (() => Snapshot); head?: Partial<Head> } = {}) {
  const told: string[] = []
  const fired: Plan[] = []
  let snaps = 0
  let t = 1_000_000
  const outcome: { value: { phase: string; outcome: string | null } | null } = { value: null }
  const head: Head = { commit: stamp.commit, lockHash: 'h1', stamp, ...opts.head }
  const r = createRestarter({
    snapshot: async () => {
      snaps++
      return typeof opts.snap === 'function' ? opts.snap() : (opts.snap ?? calm())
    },
    head: () => head,
    fire: async (p) => {
      fired.push(p)
      return 'Restarting now.'
    },
    tell: (x) => told.push(x),
    now: () => t,
    result: () => outcome.value
  })
  return { r, told, fired, snaps: () => snaps, advance: (ms: number) => (t += ms), outcome }
}
const busy = calm({ leads: [lead({ midTurn: true })] })

test('blockers with when now: nothing fires, the reply names them and offers when_idle', async () => {
  const { r, fired } = rig({ snap: busy })
  const reply = await r.ask({ rebuild: 'no', when: 'now', why: 'w' })
  assert.equal(fired.length, 0)
  assert.match(reply, /alpha/)
  assert.match(reply, /when_idle/)
  assert.equal(r.pending(), null)
})

test('blockers with when_idle set a pending restart; cancel clears it', async () => {
  const { r, fired } = rig({ snap: busy })
  const reply = await r.ask({ rebuild: 'no', when: 'when_idle', why: 'w' })
  assert.match(reply, /restart by itself once they finish/)
  assert.notEqual(r.pending(), null)
  assert.equal(fired.length, 0)
  await r.ask({ rebuild: 'no', when: 'cancel', why: '' })
  assert.equal(r.pending(), null)
})

test('a wanted rebuild with a dirty main is refused, naming at most 5 paths and suggesting rebuild no', async () => {
  const dirty = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  const { r, fired } = rig({ snap: calm({ mainGit: { midMerge: null, dirty } }) })
  const reply = await r.ask({ rebuild: 'yes', when: 'now', why: 'w' })
  assert.equal(fired.length, 0)
  assert.match(reply, /a, b, c, d, e/)
  assert.doesNotMatch(reply, /f, g|, f/)
  assert.match(reply, /rebuild 'no'/)
  assert.equal(r.restarting(), false)
})

test('auto with an up-to-date stamp does not rebuild, so a dirty main is fine', async () => {
  const { r, fired } = rig({ snap: calm({ mainGit: { midMerge: null, dirty: ['a'] } }) })
  await r.ask({ rebuild: 'auto', when: 'now', why: 'w' })
  assert.equal(fired.length, 1)
  assert.equal(fired[0].rebuild, false)
})

test('auto with a changed commit rebuilds; with no head commit and a rebuild wanted it refuses', async () => {
  const a = rig({ head: { commit: 'b'.repeat(40) } })
  await a.r.ask({ rebuild: 'auto', when: 'now', why: 'w' })
  assert.equal(a.fired[0].rebuild, true)
  assert.equal(a.fired[0].previousCommit, 'b'.repeat(40))
  const b = rig({ head: { commit: null, lockHash: null } })
  const reply = await b.r.ask({ rebuild: 'yes', when: 'now', why: 'w' })
  assert.equal(b.fired.length, 0)
  assert.match(reply, /cannot read/)
  assert.match(reply, /rebuild 'no'/)
  const c = rig({ head: { commit: null, lockHash: null } })
  await c.r.ask({ rebuild: 'no', when: 'now', why: 'w' })
  assert.equal(c.fired.length, 1)
})

test('no blockers: it looks twice, latches, fires once, and names the idle leads it will close', async () => {
  const s = calm({ leads: [lead({ name: 'a', openTask: true }), lead({ name: 'b', openTask: true })] })
  const { r, fired, snaps } = rig({ snap: s })
  const reply = await r.ask({ rebuild: 'no', when: 'now', why: 'because' })
  assert.equal(snaps(), 2)
  assert.equal(fired.length, 1)
  assert.deepEqual(fired[0], { rebuild: false, why: 'because', leadsOpen: ['a', 'b'], previousCommit: stamp.commit })
  assert.match(reply, /^Restarting now\./)
  assert.match(reply, /will be closed: a, b/)
  assert.equal(r.restarting(), true)
  assert.equal(await r.ask({ rebuild: 'no', when: 'now', why: 'again' }), 'Already restarting.')
  await r.tick()
  assert.equal(fired.length, 1)
})

test('a blocker that appears at the second look stops the restart', async () => {
  let n = 0
  const { r, fired } = rig({ snap: () => (++n === 1 ? calm() : busy) })
  const reply = await r.ask({ rebuild: 'no', when: 'now', why: 'w' })
  assert.equal(fired.length, 0)
  assert.match(reply, /alpha/)
  assert.equal(r.restarting(), false)
})

test('a failing fire unlatches and says so', async () => {
  const r = createRestarter({ snapshot: async () => calm(), head: () => ({ commit: 'c', lockHash: 'h', stamp }), fire: async () => { throw new Error('no node') }, tell: () => {}, now: () => 0, result: () => null })
  assert.match(await r.ask({ rebuild: 'no', when: 'now', why: 'w' }), /no node/)
  assert.equal(r.restarting(), false)
})

test('no node.exe: the launch throws, so the restarter unlatches and gives the reason', async () => {
  const d = tmp()
  try {
    const r = createRestarter({
      snapshot: async () => calm(),
      head: () => ({ commit: 'c', lockHash: 'h', stamp }),
      fire: (p) => launchRestart({ dataDir: d, repo: 'r', nodePath: null, plan: p, now: 1, quit: () => {} }),
      tell: () => {},
      now: () => 0,
      result: () => null
    })
    const reply = await r.ask({ rebuild: 'no', when: 'now', why: 'w' })
    assert.match(reply, /node\.exe/)
    assert.equal(r.restarting(), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('two asks at once fire once; the second is told it is already restarting', async () => {
  const { r, fired } = rig()
  const [a, b] = await Promise.all([r.ask({ rebuild: 'no', when: 'now', why: 'a' }), r.ask({ rebuild: 'no', when: 'now', why: 'b' })])
  assert.equal(fired.length, 1)
  assert.deepEqual([a, b].filter((x) => x === 'Already restarting.').length, 1)
})

test('tick: still latched after 4 minutes with no result, or not-restarted or failed, unlatches and tells', async () => {
  for (const res of [null, { phase: 'done', outcome: 'not-restarted' }, { phase: 'done', outcome: 'failed' }]) {
    const { r, told, advance, outcome } = rig()
    await r.ask({ rebuild: 'no', when: 'now', why: 'w' })
    outcome.value = res
    advance(3 * 60_000)
    await r.tick()
    assert.equal(r.restarting(), true)
    assert.equal(told.length, 0)
    advance(2 * 60_000)
    await r.tick()
    assert.equal(r.restarting(), false)
    assert.equal(told.length, 1)
    assert.match(told[0], /still running/)
  }
})

test('tick: after 4 minutes a script that is still going keeps the latch', async () => {
  const { r, told, advance, outcome } = rig()
  await r.ask({ rebuild: 'no', when: 'now', why: 'w' })
  outcome.value = { phase: 'building', outcome: null }
  advance(10 * 60_000)
  await r.tick()
  assert.equal(r.restarting(), true)
  assert.equal(told.length, 0)
})

test('tick: pending fires once the blockers are gone, telling the Director first', async () => {
  let s = busy
  const { r, fired, told } = rig({ snap: () => s })
  await r.ask({ rebuild: 'no', when: 'when_idle', why: 'w' })
  await r.tick()
  assert.equal(fired.length, 0)
  s = calm()
  await r.tick()
  assert.equal(fired.length, 1)
  assert.deepEqual(told, ['Restarting now as asked.'])
  assert.equal(r.pending(), null)
  assert.equal(r.restarting(), true)
})

test('tick: a plan that now refuses is dropped with the reason told', async () => {
  let s = busy
  const { r, fired, told } = rig({ snap: () => s })
  await r.ask({ rebuild: 'yes', when: 'when_idle', why: 'w' })
  s = calm({ mainGit: { midMerge: null, dirty: ['x.ts'] } })
  await r.tick()
  assert.equal(fired.length, 0)
  assert.equal(r.pending(), null)
  assert.equal(told.length, 1)
  assert.match(told[0], /x\.ts/)
  assert.match(told[0], /dropped/)
})

test('tick: still blocked after 60 minutes gives one reminder an hour, and keeps the pending request', async () => {
  const { r, told, advance } = rig({ snap: busy })
  await r.ask({ rebuild: 'no', when: 'when_idle', why: 'w' })
  advance(59 * 60_000)
  await r.tick()
  assert.equal(told.length, 0)
  advance(2 * 60_000)
  await r.tick()
  assert.equal(told.length, 1)
  advance(30 * 60_000)
  await r.tick()
  assert.equal(told.length, 1)
  advance(31 * 60_000)
  await r.tick()
  assert.equal(told.length, 2)
  assert.notEqual(r.pending(), null)
})

// ---------- the request, the launch, up and the report (real files) ----------

const plan: Plan = { rebuild: true, why: 'new tool', leadsOpen: ['alpha'], previousCommit: 'p'.repeat(40) }

test('launchRestart writes request.json and run.cmd, starts explorer detached, and quits after the delay', async () => {
  const d = tmp()
  try {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = []
    let unref = 0
    let quit = 0
    const reply = await launchRestart({
      dataDir: d,
      repo: 'C:\\code\\100%\\repo',
      nodePath: 'C:\\Program Files\\node\\node.exe',
      plan,
      now: 1_700_000_000_000,
      spawn: (cmd, args, opts) => {
        calls.push({ cmd, args, opts })
        return { unref: () => unref++ }
      },
      // The script's first sign shows up on the second look.
      sleep: async () => writeFileSync(join(d, 'restart', 'result.json'), JSON.stringify(result({ id: 'r-1700000000000', phase: 'closing', outcome: null }))),
      quit: () => quit++,
      quitDelayMs: 10
    })
    const dir = join(d, 'restart')
    const req = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'))
    assert.deepEqual(req, { id: 'r-1700000000000', askedAt: new Date(1_700_000_000_000).toISOString(), repo: 'C:\\code\\100%\\repo', dataDir: d, rebuild: true, why: 'new tool', leadsOpen: ['alpha'], previousCommit: 'p'.repeat(40) })
    const cmd = readFileSync(join(dir, 'run.cmd'), 'utf8').split(/\r?\n/)
    assert.equal(cmd[0], 'chcp 65001>nul')
    assert.equal(cmd[1], '@echo off')
    assert.equal(cmd[2], `"C:\\Program Files\\node\\node.exe" "C:\\code\\100%%\\repo\\scripts\\restart.ts" "${join(dir, 'request.json')}" >> "${join(dir, 'log.txt')}" 2>&1`)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cmd, 'explorer.exe')
    assert.deepEqual(calls[0].args, [join(dir, 'run.cmd')])
    assert.equal(calls[0].opts.detached, true)
    assert.equal(calls[0].opts.stdio, 'ignore')
    assert.equal(unref, 1)
    assert.match(reply, /^Restarting now \(rebuild: yes\)\. Back in about 5 minutes; I'll say what happened\.$/)
    assert.equal(quit, 0)
    await new Promise((done) => setTimeout(done, 80))
    assert.equal(quit, 1)
    assert.equal(existsSync(join(dir, 'request.json.tmp')), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('launchRestart with no node.exe throws and writes nothing', async () => {
  const d = tmp()
  try {
    let spawned = 0
    await assert.rejects(launchRestart({ dataDir: d, repo: 'r', nodePath: null, plan, now: 1, spawn: () => ((spawned++), { unref() {} }), quit: () => {} }), /node\.exe/)
    assert.equal(spawned, 0)
    assert.equal(existsSync(join(d, 'restart')), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('launchRestart: a script that never shows up means no quit, and an error naming the log', async () => {
  const d = tmp()
  try {
    let quit = 0
    let sleeps = 0
    // A result for an older request does not count.
    const stale = join(d, 'restart', 'result.json')
    mkdirSync(join(d, 'restart'), { recursive: true })
    writeFileSync(stale, JSON.stringify(result({ id: 'r-0', phase: 'closing' })))
    await assert.rejects(
      launchRestart({ dataDir: d, repo: 'r', nodePath: 'n.exe', plan, now: 7, spawn: () => ({ unref() {} }), quit: () => quit++, quitDelayMs: 1, startWaitMs: 1000, pollMs: 100, sleep: async () => void sleeps++ }),
      (e: Error) => /did not start; Jarvis keeps running; see .*log\.txt/.test(e.message)
    )
    assert.equal(sleeps, 10)
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(quit, 0)
    assert.equal(existsSync(join(d, 'restart', 'request.json')), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('launchRestart: a script that refuses before closing (phase done) means no quit, and its detail', async () => {
  const d = tmp()
  try {
    let quit = 0
    const spawn = () => {
      writeFileSync(join(d, 'restart', 'result.json'), JSON.stringify(result({ id: 'r-7', phase: 'done', outcome: 'not-restarted', detail: 'repo mismatch' })))
      return { unref() {} }
    }
    await assert.rejects(
      launchRestart({ dataDir: d, repo: 'r', nodePath: 'n.exe', plan, now: 7, spawn, quit: () => quit++, quitDelayMs: 1, startWaitMs: 1000, pollMs: 100, sleep: async () => {} }),
      (e: Error) => /refused before closing Jarvis \(repo mismatch\); Jarvis keeps running/.test(e.message)
    )
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(quit, 0)
    assert.equal(existsSync(join(d, 'restart', 'request.json')), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

test('through the restarter, a script that never starts unlatches with the reason', async () => {
  const d = tmp()
  try {
    const r = createRestarter({
      snapshot: async () => calm(),
      head: () => ({ commit: 'c', lockHash: 'h', stamp }),
      fire: (p) => launchRestart({ dataDir: d, repo: 'r', nodePath: 'n.exe', plan: p, now: 7, spawn: () => ({ unref() {} }), quit: () => {}, startWaitMs: 0, sleep: async () => {} }),
      tell: () => {},
      now: () => 0,
      result: () => null
    })
    assert.match(await r.ask({ rebuild: 'no', when: 'now', why: 'w' }), /did not start; Jarvis keeps running/)
    assert.equal(r.restarting(), false)
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
})

const result = (over: Record<string, unknown> = {}) => ({
  id: 'r-1',
  phase: 'done',
  outcome: 'rebuilt',
  rebuilt: true,
  rolledBack: false,
  commit: 'abcdef1234567890',
  previousCommit: '1234567890abcdef',
  detail: '',
  at: '2026-01-01T00:00:00.000Z',
  ...over
})
const setup = (req: Record<string, unknown> | null, res: Record<string, unknown> | null) => {
  const dir = join(tmp(), 'restart')
  mkdirSync(dir, { recursive: true })
  if (req) writeFileSync(join(dir, 'request.json'), JSON.stringify({ id: 'r-1', askedAt: new Date(0).toISOString(), leadsOpen: [], ...req }))
  if (res) writeFileSync(join(dir, 'result.json'), JSON.stringify(res))
  return { dir, done: () => rmSync(join(dir, '..'), { recursive: true, force: true }) }
}

test('markUp writes up.json once, only for the request that is at "starting"', () => {
  const s = setup({}, result({ phase: 'starting', outcome: null }))
  try {
    assert.equal(markUp(s.dir, 4242, 'abc', 5000), true)
    assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'up.json'), 'utf8')), { id: 'r-1', pid: 4242, commit: 'abc', at: new Date(5000).toISOString() })
    assert.equal(markUp(s.dir, 1, 'zzz', 9000), false)
    assert.equal(JSON.parse(readFileSync(join(s.dir, 'up.json'), 'utf8')).pid, 4242)
  } finally {
    s.done()
  }
})

test('markUp writes nothing without a request, in another phase, or for another id', () => {
  const a = setup(null, result({ phase: 'starting' }))
  const b = setup({}, result({ phase: 'building' }))
  const c = setup({}, result({ phase: 'starting', id: 'r-other' }))
  const e = setup({}, null)
  try {
    for (const s of [a, b, c, e]) {
      assert.equal(markUp(s.dir, 1, null, 1), false)
      assert.equal(existsSync(join(s.dir, 'up.json')), false)
    }
  } finally {
    ;[a, b, c, e].forEach((s) => s.done())
  }
})

test('restartReport: a finished restart is told once, with short commit, leads and no log line when all is well', () => {
  const s = setup({ leadsOpen: ['alpha', 'beta'] }, result())
  try {
    const note = restartReport(s.dir, 10)!
    assert.match(note, /was restarted, rebuilt/)
    assert.match(note, /abcdef1/)
    assert.doesNotMatch(note, /abcdef12/)
    assert.match(note, /alpha, beta/)
    assert.doesNotMatch(note, /log\.txt/)
    markReported(s.dir, 20)
    assert.equal(JSON.parse(readFileSync(join(s.dir, 'result.json'), 'utf8')).reportedAt, new Date(20).toISOString())
    assert.equal(restartReport(s.dir, 30), null)
  } finally {
    s.done()
  }
})

test('restartReport: a rollback names the detail and the log; a null commit reads as n/a', () => {
  const s = setup({}, result({ outcome: 'rolled-back', rebuilt: false, rolledBack: true, commit: null, detail: 'build failed: tsc' }))
  try {
    const note = restartReport(s.dir, 10)!
    assert.match(note, /rolled-back/)
    assert.match(note, /previous version was put back/)
    assert.match(note, /build failed: tsc/)
    assert.match(note, /n\/a \(built before build stamps\)/)
    assert.ok(note.includes(join(s.dir, 'log.txt')))
  } finally {
    s.done()
  }
})

test('restartReport: not-restarted is said as not restarted, with the log', () => {
  const s = setup({}, result({ outcome: 'not-restarted', rebuilt: false, detail: 'quit never happened' }))
  try {
    const note = restartReport(s.dir, 10)!
    assert.match(note, /was not restarted/)
    assert.ok(note.includes('log.txt'))
  } finally {
    s.done()
  }
})

test('restartReport: failed says the restart failed with the detail, not that Jarvis was not restarted', () => {
  const s = setup({}, result({ outcome: 'failed', rebuilt: false, detail: 'git pull refused' }))
  try {
    const note = restartReport(s.dir, 10)!
    assert.match(note, /the restart failed: git pull refused/)
    assert.doesNotMatch(note, /was not restarted/)
    assert.ok(note.includes('log.txt'))
  } finally {
    s.done()
  }
})

test('takeRestartNote: a starting phase gives nothing and is not used up; done then gives exactly one', () => {
  const s = setup({}, result({ phase: 'starting', outcome: null }))
  try {
    assert.equal(takeRestartNote(s.dir, 10), null)
    assert.equal(takeRestartNote(s.dir, 20), null)
    writeFileSync(join(s.dir, 'result.json'), JSON.stringify(result()))
    const note = takeRestartNote(s.dir, 30)!
    assert.match(note, /^\[Jarvis restart note, from Jarvis itself\] Restart finished/)
    assert.equal(takeRestartNote(s.dir, 40), null)
  } finally {
    s.done()
  }
})

test('restartReport: a request with no finished result is said after 15 minutes, once', () => {
  const s = setup({ askedAt: new Date(0).toISOString() }, null)
  try {
    assert.equal(restartReport(s.dir, 14 * 60_000), null)
    const note = restartReport(s.dir, 16 * 60_000)!
    assert.match(note, /never reported back/)
    assert.ok(note.includes(join(s.dir, 'log.txt')))
    markReported(s.dir, 16 * 60_000)
    assert.equal(restartReport(s.dir, 17 * 60_000), null)
    assert.equal(restartReport(s.dir, 99 * 60_000), null)
  } finally {
    s.done()
  }
})

test('restartReport: a result stuck before "done" counts as never reported, and a bare directory reports nothing', () => {
  const s = setup({}, result({ phase: 'building', outcome: null }))
  const e = setup(null, null)
  try {
    assert.match(restartReport(s.dir, 20 * 60_000)!, /never reported back \(last phase: building\)/)
    markReported(s.dir, 20 * 60_000)
    assert.equal(restartReport(s.dir, 21 * 60_000), null)
    assert.equal(restartReport(e.dir, 1e12), null)
    markReported(e.dir, 1)
    assert.equal(existsSync(join(e.dir, 'result.json')), false)
  } finally {
    s.done()
    e.done()
  }
})
