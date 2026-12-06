// Lead limits: leadsPerProject (default 2) and maxLeads (default 4). A start above one queues instead of piling up.
// The real core with a stand-in session host; everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, setLeadLimits, type Profile } from '../src/main/profile.ts'

const est = { minutes: 600, tokens: 5_000_000 }

type Queued = { id: string; project: string; worktree?: string; goal: string; tries: number }

async function setup(t: TestContext, extra: Partial<Profile> = {}, fakeTimers = false) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-limits-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  mkdirSync(join(mapDir, 'Projects'), { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted: Record<string, unknown> = {}
  const folders: Record<string, string> = {}
  for (const name of ['Demo', 'Two', 'Three']) {
    const dir = join(root, name.toLowerCase())
    folders[name] = dir
    mkdirSync(join(dir, 'docs'), { recursive: true })
    // A git repo with a main commit: a start with a worktree makes it from there.
    writeFileSync(join(dir, 'README.md'), 'x')
    for (const args of [['init', '-b', 'main'], ['add', 'README.md'], ['commit', '-m', 'first']])
      execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
    trusted[dir.replace(/\\/g, '/')] = { hasTrustDialogAccepted: true }
    writeFileSync(join(mapDir, 'Projects', `${name}.md`), `---\nfolder: '${dir}'\n---\n\n# ${name}\n`)
  }
  // The Director starts in the repo folder, so that is trusted too.
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const dir of [repoDir, repoDir.replace(/[\\/]$/, '')]) trusted[dir.replace(/\\/g, '/')] = { hasTrustDialogAccepted: true }
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: trusted }))

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  if (fakeTimers) t.mock.timers.enable({ apis: ['setInterval'] })
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  const logs: string[] = []
  const create: typeof createHost = (deps) => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push({ id, text })
      return sessions.has(id)
    },
    // Like the real host, a stopped session reports its exit, which is what frees its place under the limits.
    stop: async (id) => {
      if (sessions.delete(id)) deps?.onExit?.(id, 0, { requested: true, tail: '' })
    },
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', ...extra }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: create }, (e) => {
    if (e.kind === 'log') logs.push(e.text)
  })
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
  const start = (project: string, goal: string, worktree?: string) =>
    core.startLead(project, goal, 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, worktree)
  const queued = (): Queued[] => (existsSync(join(dataDir, 'queue.json')) ? (JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')) as { items: Queued[] }).items : [])
  const call = async (name: string, args: Record<string, unknown>) => {
    const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
    if (!client.transport) await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
    await client.callTool({ name, arguments: args })
  }
  const stop = (id: string) => call('stop_lead', { id, why: 'test' })
  /** Sends a session's own hooks to the core. */
  const hooks = async (id: string, ...events: string[]) => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    for (const hook_event_name of events) await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name, session_id: `s-${id}`, prompt: 'go' }) })
  }
  /** The lead's turn ends and its task is closed: it stays open with nothing to do. */
  const idle = async (id: string) => {
    await hooks(id, 'UserPromptSubmit', 'Stop')
    await call('close_task', { id, outcome: 'done', why: 'test' })
  }
  /** One pass of the queue, a minute on. */
  const minute = async () => {
    t.mock.timers.tick(60_000)
    await new Promise((r) => setImmediate(r))
  }
  const told = (): string[] => logs.filter((l) => l.startsWith('Queued start '))
  return { core, dataDir, sessions, sent, start, queued, stop, call, hooks, idle, minute, told }
}

test('a start above leadsPerProject (default 2) queues with the reason and the queued id; under it nothing changes', { timeout: 60_000 }, async (t) => {
  const { sessions, start, queued } = await setup(t)
  const main = await start('Demo', 'Main goal.')
  const second = await start('Demo', 'Second goal.', 'a')
  assert.ok(!('error' in main), JSON.stringify(main))
  assert.ok(!('error' in second), JSON.stringify(second))
  assert.equal(queued().length, 0)

  const third = await start('Demo', 'Third goal.', 'b')
  assert.ok('error' in third)
  assert.ok(third.queued)
  assert.match(third.error, /leadsPerProject is 2/)
  assert.match(third.error, /lead-demo, lead-demo--a/)
  assert.match(third.error, /do not start or queue it again/)
  assert.ok(third.error.includes(`cancel_queued ${third.queued}`))
  assert.equal(sessions.has('lead-demo--b'), false)
  assert.deepEqual(queued().map((q) => [q.id, q.worktree]), [[third.queued, 'b']])
})

test('leadsPerProject from the profile replaces the default', { timeout: 60_000 }, async (t) => {
  const { start, queued } = await setup(t, { leadsPerProject: 3 })
  for (const [goal, wt] of [['One.', undefined], ['Two.', 'a'], ['Three.', 'b']] as const) {
    const r = await start('Demo', goal, wt)
    assert.ok(!('error' in r), JSON.stringify(r))
  }
  const fourth = await start('Demo', 'Four.', 'c')
  assert.ok('error' in fourth)
  assert.match(fourth.error, /leadsPerProject is 3/)
  assert.equal(queued().length, 1)
})

test('limits changed in Settings are used by the next start', { timeout: 60_000 }, async (t) => {
  const { core, dataDir, start } = await setup(t)
  await start('Demo', 'One.')
  await start('Demo', 'Two.', 'a')
  const held = await start('Demo', 'Three.', 'b')
  assert.ok('error' in held)
  assert.match(held.error, /leadsPerProject is 2/)
  // The Settings save updates the profile object core reads.
  assert.deepEqual(setLeadLimits(dataDir, core.profile(), 3, 4), [])
  const third = await start('Demo', 'Three.', 'b')
  assert.ok(!('error' in third), JSON.stringify(third))
  // And the other limit: lowering maxLeads to 3 holds the next start on another project.
  assert.deepEqual(setLeadLimits(dataDir, core.profile(), 3, 3), [])
  const other = await start('Two', 'Other.')
  assert.ok('error' in other)
  assert.match(other.error, /maxLeads is 3/)
})

test('a start above maxLeads (default 4) queues with the reason',{ timeout: 60_000 }, async (t) => {
  const { sessions, start, queued } = await setup(t)
  for (const [project, goal, wt] of [['Demo', 'One.', undefined], ['Demo', 'Two.', 'a'], ['Two', 'Three.', undefined], ['Two', 'Four.', 'a']] as const) {
    const r = await start(project, goal, wt)
    assert.ok(!('error' in r), JSON.stringify(r))
  }
  const fifth = await start('Three', 'Five.')
  assert.ok('error' in fifth)
  assert.ok(fifth.queued)
  assert.match(fifth.error, /4 leads are running/)
  assert.match(fifth.error, /maxLeads is 4/)
  assert.match(fifth.error, /lead-demo, lead-demo--a, lead-two, lead-two--a/)
  assert.match(fifth.error, /starts it when a lead stops/)
  assert.equal(sessions.has('lead-three'), false)
  assert.deepEqual(queued().map((q) => q.id), [fifth.queued])
})

test('maxLeads from the profile replaces the default', { timeout: 60_000 }, async (t) => {
  const { start } = await setup(t, { maxLeads: 1 })
  const first = await start('Demo', 'One.')
  assert.ok(!('error' in first), JSON.stringify(first))
  const second = await start('Two', 'Two.')
  assert.ok('error' in second)
  assert.match(second.error, /maxLeads is 1/)
})

test('held starts are one queue entry per project, goal and worktree', { timeout: 60_000 }, async (t) => {
  const { start, queued } = await setup(t)
  await start('Demo', 'Main goal.')
  await start('Demo', 'Second goal.', 'a')
  const b1 = await start('Demo', 'Same goal.', 'b')
  const c = await start('Demo', 'Same goal.', 'c')
  const b2 = await start('Demo', 'Same goal.', 'b')
  assert.ok('queued' in b1 && 'queued' in c && 'queued' in b2)
  assert.notEqual(b1.queued, c.queued)
  assert.equal(b1.queued, b2.queued)
  assert.deepEqual(queued().map((q) => q.worktree).sort(), ['b', 'c'])
})

test('a queued start held by an idle lead with no task is told to the Director once; leads with tasks, and other projects, stay silent', { timeout: 60_000 }, async (t) => {
  const { core, sent, start, queued, hooks, idle, minute, told } = await setup(t, { directorModel: 'fable' }, true)
  assert.equal(core.startDirector(), null)
  await hooks('director', 'SessionStart', 'UserPromptSubmit', 'Stop')
  await start('Demo', 'Main goal.')
  await start('Demo', 'Second goal.', 'a')
  await start('Two', 'Other goal.')
  const held = await start('Demo', 'Third goal.', 'b')
  assert.ok('queued' in held)
  const before = queued()
  // An idle lead on another project holds none of this project's places.
  await idle('lead-two')
  await minute()
  assert.deepEqual(told(), [])

  await idle('lead-demo--a')
  for (let i = 0; i < 3; i++) await minute()
  assert.equal(told().length, 1)
  assert.match(told()[0], new RegExp(`^Queued start ${held.queued} \\(Demo\\) is held by a lead limit, and lead-demo--a is running with no task: stop_lead lead-demo--a .*cancel_queued ${held.queued}`))
  assert.deepEqual(queued(), before)
  const reached = (): boolean => sent.some((s) => s.id === 'director' && s.text.includes(`Queued start ${held.queued} `))
  // The wake goes out on Jarvis's one-second timer (mocked here), a few real seconds after the line was queued.
  for (const end = performance.now() + 20_000; performance.now() < end && !reached(); ) {
    t.mock.timers.tick(1000)
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(reached(), 'the Director was not told')
})

test('under maxLeads any idle lead with no task holds a place, and the Director is told which', { timeout: 60_000 }, async (t) => {
  const { start, idle, minute, told } = await setup(t, { maxLeads: 1 }, true)
  await start('Demo', 'One.')
  const held = await start('Two', 'Two.')
  assert.ok('queued' in held)
  await minute()
  assert.deepEqual(told(), [])
  await idle('lead-demo')
  await minute()
  await minute()
  assert.equal(told().length, 1)
  assert.match(told()[0], new RegExp(`^Queued start ${held.queued} \\(Two\\) .*lead-demo is running with no task`))
})

test('a start waiting behind its own idle lead with no task is told to the Director once', { timeout: 60_000 }, async (t) => {
  const { start, call, queued, idle, minute, told } = await setup(t, {}, true)
  await start('Demo', 'One.')
  await call('start_lead', { project: 'Demo', goal: 'Next.', estimate_minutes: 60, estimate_tokens: 100_000, after: 'lead-demo' })
  const [entry] = queued()
  await minute()
  assert.deepEqual(told(), [])
  await idle('lead-demo')
  await minute()
  await minute()
  assert.equal(told().length, 1)
  assert.match(told()[0], new RegExp(`^Queued start ${entry.id} \\(Demo\\) waits behind lead-demo, which is running with no task.*stop_lead lead-demo.*cancel_queued ${entry.id}`))
})

test('a lead with no task that is asking for an answer is not called idle', { timeout: 60_000 }, async (t) => {
  const { start, hooks, idle, minute, told } = await setup(t, { maxLeads: 1 }, true)
  await start('Demo', 'One.')
  assert.ok('queued' in (await start('Two', 'Two.')))
  await idle('lead-demo')
  await hooks('lead-demo', 'Notification')
  await minute()
  await minute()
  assert.deepEqual(told(), [])
  // Answered and at rest again, it is.
  await hooks('lead-demo', 'UserPromptSubmit', 'Stop')
  await minute()
  assert.equal(told().length, 1)
})

test('a queued start over a limit stays as it is (same id, no try) and starts once a lead has stopped',{ timeout: 60_000 }, async (t) => {
  const { core, sessions, start, queued, stop } = await setup(t, {}, true)
  await start('Demo', 'Main goal.')
  await start('Demo', 'Second goal.', 'a')
  const held = await start('Demo', 'Third goal.', 'b')
  assert.ok('queued' in held)
  const before = queued()
  assert.equal(before.length, 1)

  // Over the limit still: a minute passes and the entry is untouched.
  t.mock.timers.tick(60_000)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(queued(), before)
  assert.equal(sessions.has('lead-demo--b'), false)

  await stop('lead-demo--a')
  assert.equal(core.projectOf('lead-demo'), 'Demo')
  t.mock.timers.tick(60_000)
  // A real git worktree is made first, which takes seconds when the whole suite is running.
  for (const end = performance.now() + 30_000; performance.now() < end && (!sessions.has('lead-demo--b') || queued().length); ) await new Promise((r) => setTimeout(r, 20))
  assert.equal(sessions.has('lead-demo--b'), true)
  assert.equal(queued().length, 0)
})
