// Installed Jarvis: the hook baseline is fixed at build time (not re-read at core start), a changed hook file stops running
// sessions, and the hook commands fail closed.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { checkHooks, hashHooks, watchHooks } from '../src/main/hookIntegrity.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

const repo = fileURLToPath(new URL('..', import.meta.url))
const est = { minutes: 600, tokens: 5_000_000 }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function setup(t: TestContext, mode: 'dev' | 'installed' | 'no-hashes' | 'bad-hashes') {
  const base = mkdtempSync(join(tmpdir(), 'jarvis-hookhashes-'))
  const h = join(base, 'home')
  const dataDir = join(base, 'data')
  const mapDir = join(base, 'map')
  const fakeApp = join(base, 'app')
  mkdirSync(join(mapDir, 'Projects'), { recursive: true })
  mkdirSync(h, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  for (const d of ['hooks', 'director', 'map.example']) cpSync(join(repo, d), join(fakeApp, d), { recursive: true })
  Object.assign(process.env, { USERPROFILE: h, HOME: h, APPDATA: join(h, 'appdata'), CLAUDE_CONFIG_DIR: join(h, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), h)
  const dir = join(base, 'demo')
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'README.md'), 'x')
  for (const args of [['init', '-b', 'main'], ['add', 'README.md'], ['commit', '-m', 'first']])
    execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
  writeFileSync(join(h, '.claude.json'), JSON.stringify({ projects: { [dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${dir}'\n---\n\n# Demo\n`)

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  const sessions = new Map<string, SessionSpec>()
  const argsOf = new Map<string, string[]>()
  const create: typeof createHost = () => ({
    start: (spec, args) => {
      sessions.set(spec.id, spec)
      argsOf.set(spec.id, args ?? [])
    },
    write: (id) => sessions.has(id),
    send: async (id) => sessions.has(id),
    stop: async (id) => void sessions.delete(id),
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  const p: Profile = { ...defaultProfile(dataDir, h), name: 'Tester', mapDir, projectsRoot: base, activeHours: [0, 24] as [number, number], remoteName: '' }
  // The map a build would have fixed: taken before anything is changed.
  const good = Object.fromEntries(hashHooks(join(fakeApp, 'hooks')))
  const events: CoreEvent[] = []
  const hookHashes = mode === 'no-hashes' ? undefined : mode === 'bad-hashes' ? {} : good
  const make = () => createCore({ repoDir: fakeApp, dataDir, profile: p, remote: false, createHost: create, ...(mode === 'dev' ? {} : { installed: true, hookHashes }) }, (e) => events.push(e))
  const cores: Awaited<ReturnType<typeof createCore>>[] = []
  const fresh = async () => {
    const core = await make()
    cores.push(core)
    return core
  }
  const core = await fresh()
  t.after(async () => {
    for (const c of cores) await c.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
  })
  const start = (c: typeof core, goal: string) => c.startLead('Demo', goal, 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, undefined)
  const settingsOf = (id: string): { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } } => {
    const a = argsOf.get(id) ?? []
    return JSON.parse(readFileSync(a[a.indexOf('--settings') + 1], 'utf8'))
  }
  return { core, fresh, sessions, start, settingsOf, events, hook: (f: string) => join(fakeApp, 'hooks', f) }
}

const reinstall = /differ from the installed version.*[Rr]einstall Jarvis/
const noRestart = (s: string): void => assert.equal(/restart/i.test(s), false, s)

function hooksFolder(): { dir: string; baseline: Map<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-hookwatch-'))
  writeFileSync(join(dir, 'guard.mjs'), 'a')
  return { dir, baseline: hashHooks(dir) }
}

test('watchHooks: a timer re-check catches a change that sent no fs event', { timeout: 30_000 }, async (t) => {
  const { dir, baseline } = hooksFolder()
  const fails: string[] = []
  const w = watchHooks(dir, { check: () => checkHooks(dir, baseline), onFail: (r) => fails.push(r), intervalMs: 50, watch: () => ({ on: () => undefined, close: () => undefined }) })
  t.after(() => w.close())
  assert.equal(fails.length, 0)
  writeFileSync(join(dir, 'guard.mjs'), 'b')
  for (let i = 0; i < 40 && fails.length === 0; i++) await sleep(50)
  assert.match(fails[0] ?? '', /guard\.mjs changed/)
})

test('watchHooks: a watcher error calls onFail, and the timer keeps checking and reports recovery', { timeout: 30_000 }, async (t) => {
  const { dir, baseline } = hooksFolder()
  const fails: string[] = []
  const oks: number[] = []
  let fire: (e: Error) => void = () => undefined
  const w = watchHooks(dir, {
    check: () => checkHooks(dir, baseline),
    onFail: (r) => fails.push(r),
    onOk: () => oks.push(1),
    intervalMs: 50,
    watch: () => ({ on: (_ev, cb) => void (fire = cb), close: () => undefined })
  })
  t.after(() => w.close())
  fire(new Error('EPERM'))
  assert.equal(fails.length, 1)
  assert.match(fails[0], /watching/i)
  for (let i = 0; i < 40 && oks.length === 0; i++) await sleep(50)
  assert.equal(oks.length, 1)
  writeFileSync(join(dir, 'guard.mjs'), 'b')
  for (let i = 0; i < 40 && fails.length < 2; i++) await sleep(50)
  assert.match(fails[1] ?? '', /guard\.mjs changed/)
})

test('watchHooks: after a watcher error a passing tick does not call onOk until the watcher is re-created', { timeout: 30_000 }, async (t) => {
  const { dir, baseline } = hooksFolder()
  const oks: number[] = []
  let fire: (e: Error) => void = () => undefined
  let canWatch = true
  let made = 0
  const w = watchHooks(dir, {
    check: () => checkHooks(dir, baseline),
    onFail: () => undefined,
    onOk: () => oks.push(1),
    intervalMs: 30,
    watch: () => {
      if (!canWatch) throw new Error('EMFILE')
      made++
      return { on: (_ev, cb) => void (fire = cb), close: () => undefined }
    }
  })
  t.after(() => w.close())
  canWatch = false
  fire(new Error('EPERM'))
  await sleep(300)
  assert.equal(oks.length, 0)
  assert.equal(made, 1)
  canWatch = true
  for (let i = 0; i < 40 && oks.length === 0; i++) await sleep(30)
  assert.equal(oks.length, 1)
  assert.equal(made, 2)
})

test('watchHooks: close stops the timer and the watcher', { timeout: 30_000 }, async () => {
  const { dir, baseline } = hooksFolder()
  let closed = 0
  let checks = 0
  const w = watchHooks(dir, { check: () => (checks++, checkHooks(dir, baseline)), onFail: () => undefined, intervalMs: 30, watch: () => ({ on: () => undefined, close: () => void closed++ }) })
  await sleep(150)
  assert.ok(checks > 0)
  w.close()
  assert.equal(closed, 1)
  const after = checks
  await sleep(150)
  assert.equal(checks, after)
})

test('watchHooks: a real fs change runs the check', { timeout: 30_000 }, async (t) => {
  const { dir, baseline } = hooksFolder()
  const fails: string[] = []
  const w = watchHooks(dir, { check: () => checkHooks(dir, baseline), onFail: (r) => fails.push(r), intervalMs: 60_000 })
  t.after(() => w.close())
  writeFileSync(join(dir, 'guard.mjs'), 'b')
  for (let i = 0; i < 40 && fails.length === 0; i++) await sleep(50)
  assert.match(fails[0] ?? '', /guard\.mjs changed/)
})

test('installed with matching hashes: a lead starts', { timeout: 60_000 }, async (t) => {
  const { core, sessions, start } = await setup(t, 'installed')
  const r = await start(core, 'A goal.')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(sessions.has('lead-demo'), true)
})

test('installed: a changed hook is refused with the reinstall wording, also on a fresh core start', { timeout: 60_000 }, async (t) => {
  const { core, fresh, sessions, start, hook } = await setup(t, 'installed')
  appendFileSync(hook('guard.mjs'), '\n// edited\n')
  const r = await start(core, 'A goal.')
  assert.ok('error' in r, JSON.stringify(r))
  assert.match(r.error, reinstall)
  noRestart(r.error)
  // A restart re-reads the folder, but the hashes are the build's, so the edit is still refused.
  const again = await fresh()
  const r2 = await start(again, 'A goal.')
  assert.ok('error' in r2, JSON.stringify(r2))
  assert.match(r2.error, reinstall)
  assert.equal(sessions.size, 0)
})

for (const mode of ['no-hashes', 'bad-hashes'] as const)
  test(`installed with ${mode === 'no-hashes' ? 'no' : 'empty'} build hashes: refused, fail closed`, { timeout: 60_000 }, async (t) => {
    const { core, sessions, start } = await setup(t, mode)
    const r = await start(core, 'A goal.')
    assert.ok('error' in r, JSON.stringify(r))
    assert.match(r.error, /[Rr]einstall Jarvis/)
    noRestart(r.error)
    assert.equal(sessions.size, 0)
  })

test('installed: the guard and slot hook commands exit 2 when the script fails or is missing', { timeout: 60_000 }, async (t) => {
  const { core, start, settingsOf } = await setup(t, 'installed')
  await start(core, 'A goal.')
  const cmds = settingsOf('lead-demo').hooks.PreToolUse.flatMap((m) => m.hooks.map((x) => x.command))
  const guard = cmds.find((c) => c.includes('guard.mjs'))
  const slot = cmds.find((c) => c.includes('slot.mjs'))
  assert.match(guard ?? '', /^node "[^"]*guard\.mjs" \|\| exit 2$/)
  assert.match(slot ?? '', /^node "[^"]*slot\.mjs" --hook \|\| exit 2$/)
})

test('dev: the hook commands are as before, and a changed hook does not stop anything', { timeout: 60_000 }, async (t) => {
  const { core, sessions, start, settingsOf, hook } = await setup(t, 'dev')
  const r = await start(core, 'A goal.')
  assert.ok(!('error' in r), JSON.stringify(r))
  const cmds = settingsOf('lead-demo').hooks.PreToolUse.flatMap((m) => m.hooks.map((x) => x.command))
  assert.match(cmds.find((c) => c.includes('guard.mjs')) ?? '', /^node "[^"]*guard\.mjs"$/)
  assert.match(cmds.find((c) => c.includes('slot.mjs')) ?? '', /^node "[^"]*slot\.mjs" --hook$/)
  appendFileSync(hook('guard.mjs'), '\n// edited\n')
  await sleep(700)
  assert.equal(sessions.has('lead-demo'), true)
})

test('installed: a hook file changing stops every running session and says why', { timeout: 60_000 }, async (t) => {
  const { core, sessions, start, hook, events } = await setup(t, 'installed')
  const r = await start(core, 'A goal.')
  assert.ok(!('error' in r), JSON.stringify(r))
  sessions.set('director', { id: 'director', name: 'Jarvis Director', cwd: '.' })
  sessions.set('front', { id: 'front', name: 'Jarvis', cwd: '.' })
  appendFileSync(hook('slot.mjs'), '\n// edited\n')
  for (let i = 0; i < 40 && sessions.size > 0; i++) await sleep(100)
  assert.equal(sessions.size, 0)
  const said = events.filter((e) => e.kind === 'log').map((e) => (e as { text: string }).text).join('\n')
  assert.match(said, reinstall)
})
