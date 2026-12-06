// An installed Jarvis, core and profile side: the rules file, where the Director runs, and the hook check before each kind of session.
import { test, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'
import { hashHooks } from '../src/main/hookIntegrity.ts'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, writeRules, type Profile } from '../src/main/profile.ts'

const repo = fileURLToPath(new URL('..', import.meta.url))
const est = { minutes: 600, tokens: 5_000_000 }
const stopped = /differ from the installed version.*[Rr]einstall Jarvis/

// ---- writeRules ----
const root = mkdtempSync(join(tmpdir(), 'jarvis-installed-core-rules-'))
const home0 = join(root, 'home')
const app = join(root, 'Programs', 'Jarvis', 'resources', 'app')
const project = join(root, 'project')
for (const d of [home0, app, project, join(root, 'inst'), join(root, 'dev')]) mkdirSync(d, { recursive: true })
const saved = { APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
Object.assign(process.env, { APPDATA: join(root, 'appdata'), USERPROFILE: home0, HOME: home0 })
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})
const prof = { ...defaultProfile(join(root, 'inst'), home0), name: 'Tester', mapDir: join(home0, 'map') }
const rulesInstalled = writeRules(join(root, 'inst'), prof, [], app)
const rulesDev = writeRules(join(root, 'dev'), prof, [])
type Rule = Record<string, unknown>
const readRules = (f: string): Rule[] => JSON.parse(readFileSync(f, 'utf8')) as Rule[]

for (const [what, file, dir] of [['installed', rulesInstalled, join(root, 'inst')], ['dev', rulesDev, join(root, 'dev')]] as const)
  for (const name of ['rules.json', 'approvals.json'])
    test(`${what}: ${name} in the data folder has a read-only rule that binds every session`, () => {
      const rule = readRules(file).find((r) => r.dir === join(dir, name))
      assert.ok(rule, `no rule for ${name}`)
      assert.equal(rule.kind, 'readonly')
      assert.equal('leads' in rule, false)
      assert.deepEqual(rule.except, [])
    })

test('installed: the program folder rule has no cwdFallback field and has mentionBlocks', () => {
  const rule = readRules(rulesInstalled).find((r) => r.dir === app)
  assert.ok(rule)
  assert.equal('cwdFallback' in rule, false)
  assert.equal(rule.mentionBlocks, true)
  assert.equal('leads' in rule, false)
})

test('dev: no program folder rule', () => {
  assert.equal(readRules(rulesDev).some((r) => String(r.reason).includes('program folder')), false)
})

test('the guard refuses the Director and a lead editing rules.json or approvals.json, but not a sibling file', () => {
  const approvals = join(root, 'approvals-unused.json')
  writeFileSync(approvals, '[]')
  for (const rules of [rulesInstalled, rulesDev]) {
    const dataDir = rules === rulesInstalled ? join(root, 'inst') : join(root, 'dev')
    for (const who of [{}, { lead: 'L1' }])
      for (const name of ['rules.json', 'approvals.json'])
        for (const tool of ['Edit', 'Write']) {
          const d = decide({ tool_name: tool, cwd: project, tool_input: { file_path: join(dataDir, name) } }, approvals, rules, { ...who, project })
          assert.equal(d.allow, false, `${tool} ${name} ${JSON.stringify(who)}: ${JSON.stringify(d)}`)
        }
  }
})

// ---- the core ----
async function setup(t: TestContext, installed: boolean, extra: Partial<Profile> = {}) {
  const base = mkdtempSync(join(tmpdir(), 'jarvis-installed-core2-'))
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
  const trust = (d: string) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }] as const
  writeFileSync(join(h, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([trust(dir), trust(fakeApp), trust(join(dataDir, 'director')), trust(join(dataDir, 'front'))]) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${dir}'\n---\n\n# Demo\n`)

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  const sessions = new Map<string, SessionSpec>()
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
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
  const p: Profile = { ...defaultProfile(dataDir, h), name: 'Tester', mapDir, projectsRoot: base, activeHours: [0, 24] as [number, number], remoteName: '', ...extra }
  const core = await createCore({ repoDir: fakeApp, dataDir, profile: p, remote: false, createHost: create, ...(installed ? { installed: true, hookHashes: Object.fromEntries(hashHooks(join(fakeApp, 'hooks'))) } : {}) })
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
  })
  const hook = (f: string) => join(fakeApp, 'hooks', f)
  return { core, sessions, dataDir, fakeApp, dir, hook }
}

test('installed core: the rules file the core writes holds the data-file and program-folder rules', { timeout: 60_000 }, async (t) => {
  const { dataDir, fakeApp } = await setup(t, true)
  const rules = readRules(join(dataDir, 'rules.json'))
  assert.ok(rules.find((r) => r.dir === join(dataDir, 'rules.json') && !('leads' in r)))
  assert.ok(rules.find((r) => r.dir === join(dataDir, 'approvals.json') && !('leads' in r)))
  assert.ok(rules.find((r) => r.dir === fakeApp && r.mentionBlocks === true && !('cwdFallback' in r)))
})

test('installed core: refreshRules keeps the program-folder rule', { timeout: 60_000 }, async (t) => {
  const { core, dataDir, fakeApp } = await setup(t, true)
  core.refreshRules()
  assert.ok(readRules(join(dataDir, 'rules.json')).find((r) => r.dir === fakeApp))
})

test('installed core: the Director runs in a folder of its own under the data folder, not the program folder', { timeout: 60_000 }, async (t) => {
  const { core, sessions, dataDir, fakeApp } = await setup(t, true, { directorModel: 'fable' })
  assert.equal(core.startDirector(), null)
  const cwd = sessions.get('director')?.cwd
  assert.equal(cwd, join(dataDir, 'director'))
  assert.notEqual(cwd, fakeApp)
  assert.equal(existsSync(join(dataDir, 'director')), true)
})

test('dev core: the Director runs in the repository folder', { timeout: 60_000 }, async (t) => {
  const { core, sessions, fakeApp } = await setup(t, false, { directorModel: 'fable' })
  assert.equal(core.startDirector(), null)
  assert.equal(sessions.get('director')?.cwd, fakeApp)
})

test('installed core: the front voice never runs in the program folder', { timeout: 60_000 }, async (t) => {
  const { core, sessions, fakeApp } = await setup(t, true)
  assert.equal(core.startDirector(), null)
  assert.notEqual(sessions.get('front')?.cwd, fakeApp)
})

for (const [what, model] of [['the Director', 'fable'], ['the front voice', 'auto']] as const)
  test(`installed core: a changed hook file stops ${what} from starting`, { timeout: 60_000 }, async (t) => {
    const { core, sessions, hook } = await setup(t, true, { directorModel: model })
    appendFileSync(hook('guard.mjs'), '\n// edited\n')
    const r = core.startDirector()
    assert.match(String(r), stopped)
    assert.equal(sessions.size, 0)
  })

test('installed core: a changed hook file stops a brief before it spawns anything', { timeout: 60_000 }, async (t) => {
  const { core, hook } = await setup(t, true)
  appendFileSync(hook('guard.mjs'), '\n// edited\n')
  await core.morningBrief(true)
  const until = Date.now() + 20_000
  while (core.briefRun()?.state !== 'failed' && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
  const run = core.briefRun()
  assert.equal(run?.state, 'failed')
  assert.match(String((run as { why?: string }).why), stopped)
})

test('installed core: a failed hook check makes no worktree', { timeout: 60_000 }, async (t) => {
  const { core, sessions, dir, hook } = await setup(t, true)
  appendFileSync(hook('guard.mjs'), '\n// edited\n')
  const r = await core.startLead('Demo', 'A goal.', 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, 'wt1')
  assert.ok('error' in r, JSON.stringify(r))
  assert.match(r.error, stopped)
  assert.equal(sessions.size, 0)
  assert.equal(existsSync(join(dir, '.claude', 'worktrees', 'wt1')), false)
  const branches = execFileSync('git', ['-C', dir, 'branch', '--list', 'jarvis/wt1'], { encoding: 'utf8' })
  assert.equal(branches.trim(), '')
})

test('installed core: a hook changed while the worktree is being made stops the lead, and no settings file is left', { timeout: 60_000 }, async (t) => {
  const { core, sessions, dir, hook, dataDir } = await setup(t, true)
  // Jarvis runs git with hooks off, so the guard is edited from here the moment the worktree folder appears.
  const poll = setInterval(() => {
    if (existsSync(join(dir, '.claude', 'worktrees', 'wt2'))) {
      clearInterval(poll)
      appendFileSync(hook('guard.mjs'), '\n// edited\n')
    }
  }, 1)
  t.after(() => clearInterval(poll))
  const r = await core.startLead('Demo', 'A goal.', 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, 'wt2')
  assert.ok('error' in r, JSON.stringify(r))
  assert.match(r.error, stopped)
  assert.equal(sessions.size, 0)
  const left = existsSync(join(dataDir, 'sessions')) ? readdirSync(join(dataDir, 'sessions')).filter((f) => /demo/i.test(f)) : []
  assert.deepEqual(left, [])
})

test('installed core: an unchanged copy still makes the worktree and starts the lead', { timeout: 60_000 }, async (t) => {
  const { core, sessions, dir } = await setup(t, true)
  const r = await core.startLead('Demo', 'A goal.', 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, 'wt1')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(existsSync(join(dir, '.claude', 'worktrees', 'wt1')), true)
  assert.equal(sessions.size, 1)
})
