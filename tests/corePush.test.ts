// The Director's push tool through the real core with fake git and gh: a public repo is filed in the inbox, only the user's own
// bare Yes pushes the approved commit, and both outcomes are logged. Everything lives in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore, pushAway } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'
import type { PushRunners, Run } from '../src/main/push.ts'
import { saveRun } from '../src/main/run.ts'

const SHA = 'b'.repeat(40)
const TIP = 'a'.repeat(40)
const REMOTE = 'https://github.com/owner/repo.git'
const ok = (out = ''): Run => ({ ok: true, out, err: '' })
const bad = (err = 'unexpected command'): Run => ({ ok: false, out: '', err })

function standInHost() {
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
  return { create }
}

test('the push tool asks the inbox for a public repo; only the user own Yes pushes the approved sha', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-push-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const pub = join(root, 'pub')
  const dup = join(root, 'dup')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), pub, dup]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const fwd = (d: string): string => d.replace(/\\/g, '/')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([pub, dup, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [fwd(d), { hasTrustDialogAccepted: true }])) }))
  const note = (name: string, folder: string, live: string): void => writeFileSync(join(mapDir, 'Projects', `${name}.md`), `---\nfolder: '${folder}'\nlive_users: ${live}\n---\n\n# ${name}\n`)
  note('Pub', pub, 'no')
  // Two map entries for one folder: the stricter one decides.
  note('DupA', dup, 'no')
  note('DupB', dup, 'unknown')

  const pushes: string[] = []
  const answerFor = (folder: string, args: string[], gh: boolean): Run => {
    const key = args.join(' ')
    if (gh) return ok(`{"visibility":"${folder === pub ? 'PUBLIC' : 'PRIVATE'}"}`)
    if (key.startsWith('config --get-regexp')) return { ok: false, out: '', err: '', code: 1 }
    if (key === 'rev-parse --abbrev-ref HEAD') return ok('main\n')
    if (key.startsWith('check-ref-format')) return ok('main\n')
    if (key === 'rev-parse --verify refs/heads/main') return ok(SHA + '\n')
    if (key === 'remote get-url --push --all origin') return ok(REMOTE + '\n')
    if (key.startsWith('ls-remote')) return ok(`${TIP}\trefs/heads/main\n`)
    if (key.startsWith('merge-base')) return ok()
    if (key.startsWith('rev-list --count')) return ok('1\n')
    if (key.startsWith('log ')) return ok(`${SHA}\n\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n+const x = 1\n`)
    if (key.startsWith('push ')) {
      pushes.push(`${folder === pub ? 'pub' : 'dup'}: ${key}`)
      return ok()
    }
    return bad()
  }
  const pushRunners: PushRunners = { git: async (f, a) => answerFor(f, a, false), gh: async (f, a) => answerFor(f, a, true) }

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })

  const logs: string[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'auto' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: standInHost().create, pushRunners }, (e) => {
    if (e.kind === 'log') logs.push(e.text)
  })
  const clients: Client[] = []
  t.after(async () => {
    for (const c of clients) await c.close()
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(core.startDirector(), null)
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  const client = new Client({ name: 'test', version: '1' })
  clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }
  const actions = (): string => {
    try {
      return readFileSync(join(dataDir, 'director-actions.jsonl'), 'utf8')
    } catch {
      return ''
    }
  }
  const pushItems = (): { id: string; question: string }[] => core.questions().filter((q) => /^Push /.test(q.question))

  // Public repo: filed for approval, nothing pushed, and the action is logged.
  const reply = await tool('push', { project: 'Pub', why: 'ship the fix' })
  assert.match(reply, /PUBLIC/)
  assert.deepEqual(pushes, [])
  const items = pushItems()
  assert.equal(items.length, 1)
  assert.match(actions(), /asked-approval/)

  // Someone other than the user saying Yes pushes nothing.
  core.answer(items[0].id, 'Yes')
  await settle()
  assert.deepEqual(pushes, [])

  // The user's own bare Yes pushes exactly the approved sha, to the checked REMOTE.
  assert.equal(core.answerByUser(items[0].id, 'Yes'), true)
  await settle()
  assert.deepEqual(pushes, [`pub: push --no-verify --no-follow-tags --recurse-submodules=no ${REMOTE} ${SHA}:refs/heads/main`])
  assert.ok(logs.some((l) => l.startsWith('Pushed main')), 'the push is logged')
  assert.match(actions(), /"kind":"pushed"/)

  // The same branch asked again, and the user says No: nothing is pushed (what No logs is not asserted here).
  const again = await tool('push', { project: 'Pub', why: 'again' })
  assert.match(again, /PUBLIC/)
  const second = pushItems()
  assert.equal(second.length, 1)
  core.answerByUser(second[0].id, 'No')
  await settle()
  assert.equal(pushes.length, 1)

  // Two map entries for one folder: DupA says "no" but DupB says "unknown", so it still asks.
  const dupReply = await tool('push', { project: 'DupA', why: 'ship it' })
  assert.match(dupReply, /live users/i)
  assert.equal(pushes.length, 1)
  assert.equal(pushItems().length, 1)
})

test('while a run is open an away push of main is parked: needs approval, parked item, one park, no push', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-pushpark-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const app = join(root, 'app')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), app]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const fwd = (d: string): string => d.replace(/\\/g, '/')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([app, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [fwd(d), { hasTrustDialogAccepted: true }])) }))
  writeFileSync(join(mapDir, 'Projects', 'App.md'), `---\nfolder: '${app}'\nlive_users: no\n---\n\n# App\n`)

  const pushes: string[] = []
  const answer = (args: string[], gh: boolean): Run => {
    const key = args.join(' ')
    if (gh) return ok('{"visibility":"PRIVATE"}')
    if (key.startsWith('config --get-regexp')) return { ok: false, out: '', err: '', code: 1 }
    if (key.startsWith('check-ref-format')) return ok('main\n')
    if (key === 'rev-parse --verify refs/heads/main') return ok(SHA + '\n')
    if (key === 'remote get-url --push --all origin') return ok(REMOTE + '\n')
    if (key.includes('--symref')) return ok(`ref: refs/heads/main\tHEAD\n${TIP}\tHEAD\n`)
    if (key.startsWith('ls-remote')) return ok(`${TIP}\trefs/heads/main\n`)
    if (key.startsWith('merge-base')) return ok()
    if (key.startsWith('rev-list --count')) return ok('1\n')
    if (key.startsWith('log ')) return ok(`${SHA}\n\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n+const x = 1\n`)
    if (key.startsWith('push ')) {
      pushes.push(key)
      return ok()
    }
    return bad()
  }
  const pushRunners: PushRunners = { git: async (_f, a) => answer(a, false), gh: async (_f, a) => answer(a, true) }

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'auto' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: standInHost().create, pushRunners }, () => undefined)
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(core.startDirector(), null)
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  const saved = saveRun(dataDir, [{ project: 'App', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [{ id: 'a', title: 'Task a', minutes: 30, tokens: 10_000, after: [], approvedBy: 'user' }] }])
  assert.ok(!('refused' in saved))
  writeFileSync(join(dataDir, 'run-log.json'), JSON.stringify({ version: 1, startedAt: Date.now(), endedAt: null, done: [], parks: [] }))

  const reply = await tool('push', { project: 'App', branch: 'main', why: 'ship it' })
  assert.match(reply, /parked/i)
  assert.deepEqual(pushes, [])
  const items = core.questions().filter((q) => /^Push /.test(q.question))
  assert.equal(items.length, 1)
  assert.equal(items[0].parked, true)
  const parks = (JSON.parse(readFileSync(join(dataDir, 'run-log.json'), 'utf8')) as { parks: { action: string }[] }).parks
  assert.equal(parks.length, 1)
  assert.equal(parks[0].action, 'push main')
})

test('pushAway: an ended run (endedAt is a number) is not away; open, corrupt or odd logs are; no log is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pushaway-'))
  const at = (text: string | null): boolean => {
    rmSync(join(dir, 'run-log.json'), { force: true })
    if (text !== null) writeFileSync(join(dir, 'run-log.json'), text)
    return pushAway(dir, null)
  }
  assert.equal(at(null), false)
  assert.equal(at(JSON.stringify({ version: 1, startedAt: 1, endedAt: 2, done: [], parks: [] })), false)
  assert.equal(at(JSON.stringify({ version: 1, startedAt: 1, endedAt: null, done: [], parks: [] })), true)
  assert.equal(at(JSON.stringify({ version: 1, endedAt: '2026-01-01' })), true)
  assert.equal(at(JSON.stringify({ version: 2, endedAt: 2 })), true)
  assert.equal(at('not json'), true)
  assert.equal(pushAway(dir, 'run-1'), true)
  rmSync(dir, { recursive: true, force: true })
})

test('a run log that cannot be read counts as away: a push of main is narrowed to needs-approval',{ timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-pushcorrupt-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const app = join(root, 'app')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), app]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const fwd = (d: string): string => d.replace(/\\/g, '/')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([app, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [fwd(d), { hasTrustDialogAccepted: true }])) }))
  writeFileSync(join(mapDir, 'Projects', 'App.md'), `---\nfolder: '${app}'\nlive_users: no\n---\n\n# App\n`)

  const pushes: string[] = []
  const answer = (args: string[], gh: boolean): Run => {
    const key = args.join(' ')
    if (gh) return ok('{"visibility":"PRIVATE"}')
    if (key.startsWith('config --get-regexp')) return { ok: false, out: '', err: '', code: 1 }
    if (key.startsWith('check-ref-format')) return ok('main\n')
    if (key === 'rev-parse --verify refs/heads/main') return ok(SHA + '\n')
    if (key === 'remote get-url --push --all origin') return ok(REMOTE + '\n')
    if (key.includes('--symref')) return ok(`ref: refs/heads/main\tHEAD\n${TIP}\tHEAD\n`)
    if (key.startsWith('ls-remote')) return ok(`${TIP}\trefs/heads/main\n`)
    if (key.startsWith('merge-base')) return ok()
    if (key.startsWith('rev-list --count')) return ok('1\n')
    if (key.startsWith('log ')) return ok(`${SHA}\n\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n+const x = 1\n`)
    if (key.startsWith('push ')) {
      pushes.push(key)
      return ok()
    }
    return bad()
  }
  const pushRunners: PushRunners = { git: async (_f, a) => answer(a, false), gh: async (_f, a) => answer(a, true) }

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'auto' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: standInHost().create, pushRunners }, () => undefined)
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(core.startDirector(), null)
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  writeFileSync(join(dataDir, 'run-log.json'), 'not json')

  const reply = await tool('push', { project: 'App', branch: 'main', why: 'ship it' })
  assert.match(reply, /Not pushed/)
  assert.deepEqual(pushes, [])
  assert.equal(core.questions().filter((q) => /^Push /.test(q.question)).length, 1)
})
