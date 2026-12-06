// An installed Jarvis: its program folder is read only for every session, and a changed hook file stops the next session start.
import { test, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { hashHooks } from '../src/main/hookIntegrity.ts'
import { defaultProfile, writeRules, type Profile } from '../src/main/profile.ts'

const repo = fileURLToPath(new URL('..', import.meta.url))

// ---- the guard ----
const root = mkdtempSync(join(tmpdir(), 'jarvis-installed-'))
const appdata = join(root, 'appdata')
const home = join(root, 'home')
const data = join(appdata, 'jarvis')
const app = join(root, 'Programs', 'Jarvis', 'resources', 'app')
const project = join(root, 'project')
for (const d of [data, home, app, project, join(root, 'inst'), join(root, 'dev')]) mkdirSync(d, { recursive: true })
const saved = { APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
Object.assign(process.env, { APPDATA: appdata, USERPROFILE: home, HOME: home })
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const profile = { ...defaultProfile(data, home), name: 'Tester', mapDir: join(home, 'map') }
const rulesInstalled = writeRules(join(root, 'inst'), profile, [], app)
const rulesDev = writeRules(join(root, 'dev'), profile, [])
const approvals = join(root, 'approvals.json')
writeFileSync(approvals, '[]')

type Who = { lead?: string }
const LEAD: Who = { lead: 'L1' }
const DIRECTOR: Who = {}
const run = (tool: string, input: object, who: Who, rules: string, cwd = project) =>
  decide({ tool_name: tool, cwd, tool_input: input }, approvals, rules, { ...who, project })
const appRefusal = (d: { allow: boolean; message?: string }) => d.allow === false && (d.message ?? '').includes('installed program folder') && (d.message ?? '').includes('read-only')

const TARGETS = [join(app, 'hooks', 'guard.mjs'), join(app, 'hooks', 'slot.mjs'), join(app, 'hooks', 'awayPrompt.mjs'), join(app, 'out', 'main', 'index.js')]

for (const [name, who] of [['a lead', LEAD], ['the Director', DIRECTOR]] as Array<[string, Who]>)
  for (const file of TARGETS) {
    for (const tool of ['Edit', 'Write'])
      test(`installed, ${name}: ${tool} to ${file} is refused`, () => {
        const d = run(tool, { file_path: file }, who, rulesInstalled)
        assert.equal(appRefusal(d), true, JSON.stringify(d))
      })
    test(`installed, ${name}: a shell redirect into ${file} is refused`, () => {
      const d = run('Bash', { command: `echo x > ${file}` }, who, rulesInstalled)
      assert.equal(appRefusal(d), true, JSON.stringify(d))
    })
  }

test('dev copy (no program folder rule): an Edit to a hooks file is not refused by this rule', () => {
  for (const who of [LEAD, DIRECTOR]) {
    const d = run('Edit', { file_path: TARGETS[0] }, who, rulesDev)
    assert.equal((d.message ?? '').includes('installed program folder'), false, JSON.stringify(d))
  }
})

test('a shell write that names the program folder is still refused when the cwd is elsewhere, and with the cwd inside', () => {
  for (const cwd of [project, app])
    for (const command of [`echo hi > ${join(app, 'hooks', 'guard.mjs')}`, `cd ${app} && echo hi > hooks/guard.mjs`]) {
      const d = run('Bash', { command }, DIRECTOR, rulesInstalled, cwd)
      assert.equal(appRefusal(d), true, `${command}: ${JSON.stringify(d)}`)
    }
})

test('without appDir the rules file is as before; with it, one more rule with no leads field', () => {
  const plain = JSON.parse(readFileText(rulesDev)) as Array<Record<string, unknown>>
  const inst = JSON.parse(readFileText(rulesInstalled)) as Array<Record<string, unknown>>
  assert.equal(inst.length, plain.length + 1)
  const rule = inst.find((r) => r.dir === app)
  assert.deepEqual(rule, { kind: 'readonly', reason: `Jarvis's installed program folder ${app}`, dir: app, except: [], mentionBlocks: true })
  assert.equal('leads' in (rule ?? {}), false)
})
function readFileText(f: string): string {
  return readFileSync(f, 'utf8')
}

// ---- the core: a changed hook file stops the next session start ----
const est = { minutes: 600, tokens: 5_000_000 }

async function setup(t: TestContext, installed: boolean) {
  const base = mkdtempSync(join(tmpdir(), 'jarvis-installed-core-'))
  const h = join(base, 'home')
  const dataDir = join(base, 'data')
  const mapDir = join(base, 'map')
  const fakeApp = join(base, 'app')
  mkdirSync(join(mapDir, 'Projects'), { recursive: true })
  mkdirSync(h, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  // The fake install: a copy of what core reads from the repository; hooks/ is copied so the real one is never touched.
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
  const p: Profile = { ...defaultProfile(dataDir, h), name: 'Tester', mapDir, projectsRoot: base, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fakeApp, dataDir, profile: p, remote: false, createHost: create, ...(installed ? { installed: true, hookHashes: Object.fromEntries(hashHooks(join(fakeApp, 'hooks'))) } : {}) })
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
  })
  const start = (goal: string, worktree?: string) => core.startLead('Demo', goal, 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, worktree)
  return { sessions, start, hook: (f: string) => join(fakeApp, 'hooks', f), fakeApp }
}

const stopped = /Jarvis's hooks differ from the installed version/

const CHANGES: Array<[string, (hook: (f: string) => string) => void, string]> = [
  ['a hook file changed', (hook) => appendFileSync(hook('guard.mjs'), '\n// edited\n'), 'guard.mjs'],
  ['a hook file deleted', (hook) => rmSync(hook('slot.mjs')), 'slot.mjs'],
  ['a hook file renamed', (hook) => renameSync(hook('awayPrompt.mjs'), hook('awayPrompt.old')), 'awayPrompt'],
  ['a hook file with broken syntax', (hook) => writeFileSync(hook('guard.mjs'), 'export const decide = (\n'), 'guard.mjs'],
  ['a new file in hooks', (hook) => writeFileSync(hook('extra.mjs'), 'export {}\n'), 'extra.mjs']
]

for (const [what, change, file] of CHANGES)
  test(`installed core: ${what} after start stops the next lead start, and the host never starts it`, { timeout: 60_000 }, async (t) => {
    const { sessions, start, hook } = await setup(t, true)
    change(hook)
    const r = await start('A goal.')
    assert.ok('error' in r, JSON.stringify(r))
    assert.match(r.error, stopped)
    assert.ok(r.error.includes(file), r.error)
    assert.equal(sessions.size, 0)
  })

test('installed core: an unchanged copy starts a lead normally', { timeout: 60_000 }, async (t) => {
  const { sessions, start } = await setup(t, true)
  const r = await start('A goal.')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(sessions.has('lead-demo'), true)
})

test('dev core: a changed hook file does not stop a lead start', { timeout: 60_000 }, async (t) => {
  const { sessions, start, hook } = await setup(t, false)
  appendFileSync(hook('guard.mjs'), '\n// edited\n')
  const r = await start('A goal.')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(sessions.has('lead-demo'), true)
})

test('installed core: a guard that cannot be loaded fails core start with a clear error', { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'jarvis-installed-broken-'))
  const fakeApp = join(base, 'app')
  for (const d of ['hooks', 'director', 'map.example']) cpSync(join(repo, d), join(fakeApp, d), { recursive: true })
  writeFileSync(join(fakeApp, 'hooks', 'guard.mjs'), 'export const x = (\n')
  const dataDir = join(base, 'data')
  mkdirSync(dataDir, { recursive: true })
  const p: Profile = { ...defaultProfile(dataDir, join(base, 'home')), name: 'Tester', mapDir: join(base, 'map'), remoteName: '' }
  await assert.rejects(createCore({ repoDir: fakeApp, dataDir, profile: p, remote: false, installed: true }), /guard/i)
})
