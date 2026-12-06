// What waits while the Claude login is out: the real core and Director tools with a stand-in session host, a fake probe
// and a fake transcript reader, on a fake clock. Everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { applyHook } from '../src/main/status.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { loginFailed, type LoginStatus } from '../src/main/claudeLogin.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

const MIN = 60_000
const ESTIMATE = { minutes: 6000, tokens: 5_000_000 }
const OUT: LoginStatus = { loggedIn: false, expiresAt: null }
const IN: LoginStatus = { loggedIn: true, expiresAt: null }

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-loginhold-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const names = ['One', 'Two', 'Three']
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...names.map((n) => join(root, n))]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([repoDir, ...names.map((n) => join(root, n))].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) }))
  for (const n of names) writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${join(root, n)}'\n---\n\n# ${n}\n`)
  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const advance = async (ms: number, step = 500): Promise<void> => {
    for (let done = 0; done < ms; done += step) {
      t.mock.timers.tick(Math.min(step, ms - done))
      await new Promise((r) => setImmediate(r))
    }
  }
  const sessions = new Map<string, SessionSpec>()
  const started: string[] = []
  /** Everything typed into a session, an Enter or Escape included. */
  const typed: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  const create: typeof createHost = (deps) => {
    onExit = deps?.onExit
    return {
      start: (spec) => {
        started.push(spec.id)
        sessions.set(spec.id, spec)
      },
      write: (id, text) => {
        typed.push({ id, text })
        return sessions.has(id)
      },
      send: async (id, text) => {
        typed.push({ id, text })
        return sessions.has(id)
      },
      stop: async (id) => {
        if (sessions.delete(id)) onExit?.(id, 0, { requested: true, tail: '' })
      },
      running: (id) => sessions.has(id),
      list: () => [...sessions.values()],
      pid: () => null,
      jobs: () => [],
      output: () => '',
      mark: () => 0,
      since: () => '',
      exited: () => null
    }
  }
  const events: CoreEvent[] = []
  const fake = { status: IN }
  const login = { probe: (): Promise<LoginStatus> => Promise.resolve(fake.status), failedAt: loginFailed }
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24], remoteName: '', directorModel: 'fable' }
  let live: Awaited<ReturnType<typeof createCore>> | null = null
  let client: Client | null = null
  const stop = async (): Promise<void> => {
    await client?.close()
    client = null
    await live?.shutdown()
    live = null
    stopDirectorTools()
  }
  const boot = async () => {
    live = await createCore(
      { repoDir, dataDir, profile, remote: false, createHost: create, readResources: () => ({ freeGb: 20, cpuPercent: 10, note: '' }), discordSend: async () => ({ ok: true }), login },
      (e) => void events.push(e)
    )
    await advance(1000)
    return live
  }
  t.after(async () => {
    await stop()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  const retask = async (id: string, goal: string): Promise<string> => {
    if (!client) {
      const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
      client = new Client({ name: 'test', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
    }
    const out = await client.callTool({ name: 'retask', arguments: { id, goal, estimate_minutes: 6000, estimate_tokens: 5_000_000, why: 'test' } })
    return (out.content as { text: string }[])[0].text
  }
  const transcript = (id: string): string => join(root, `${id}.jsonl`)
  const write = (id: string, record: object): void => appendFileSync(transcript(id), `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`)
  const to = (id: string, from = 0): string[] => typed.slice(from).filter((x) => x.id === id).map((x) => x.text)
  const reports = (): number => {
    const file = join(dataDir, 'events.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"kind":"report"')).length : 0
  }
  return { root, mapDir, dataDir, events, fake, started, typed, advance, boot, stop, retask, transcript, write, to, reports }
}

type Setup = Awaited<ReturnType<typeof setup>>
type Core = Awaited<ReturnType<Setup['boot']>>

/** A lead that has taken its first goal and ended that turn normally. */
async function startedLead(s: Setup, core: Core, project: string): Promise<string> {
  const lead = await core.startLead(project, 'A goal.', 'sonnet', ESTIMATE)
  assert.ok(!('error' in lead), JSON.stringify(lead))
  writeFileSync(s.transcript(lead.id), '')
  applyHook(lead.id, { hook_event_name: 'SessionStart', source: 'startup', transcript_path: s.transcript(lead.id) })
  await s.advance(2000)
  await normalTurn(s, lead.id, s.to(lead.id).at(-1)!)
  return lead.id
}

async function normalTurn(s: Setup, id: string, prompt: string): Promise<void> {
  applyHook(id, { hook_event_name: 'UserPromptSubmit', prompt })
  s.write(id, { type: 'user', message: { content: prompt } })
  await s.advance(1000)
  s.write(id, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'The work is going on.' }] } })
  applyHook(id, { hook_event_name: 'Stop' })
  await s.advance(6000)
}

async function failedTurn(s: Setup, id: string): Promise<void> {
  s.fake.status = OUT
  applyHook(id, { hook_event_name: 'UserPromptSubmit', prompt: 'Go on.' })
  s.write(id, { type: 'user', message: { content: 'Go on.' } })
  await s.advance(1000)
  s.write(id, { type: 'assistant', isApiErrorMessage: true, error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Please run /login' }] } })
  applyHook(id, { hook_event_name: 'StopFailure' })
  await s.advance(3000)
}

async function loginBack(s: Setup, core: Core): Promise<void> {
  s.fake.status = IN
  assert.equal((await core.loginCheck()).loggedIn, true)
  await s.advance(3000)
}

test('starts and retasks are held while the login is out and go ahead once it is back', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const one = await startedLead(s, core, 'One')
  const two = await startedLead(s, core, 'Two')
  await failedTurn(s, one)
  const from = s.typed.length

  const held = await core.startLead('Three', 'Another goal.', 'sonnet', ESTIMATE)
  assert.ok('error' in held && held.queued, JSON.stringify(held))
  assert.match(held.error, /Claude login is out/)
  assert.match(await s.retask(two, 'The second goal.'), /Claude login is out/)
  await s.advance(20 * MIN, 5000)
  assert.deepEqual(s.typed.slice(from), [])
  assert.ok(!s.started.includes('lead-three'))

  await loginBack(s, core)
  assert.ok(s.started.includes('lead-three'))
  assert.ok(s.to(two, from).some((x) => x.startsWith('/compact')), JSON.stringify(s.to(two, from)))
  assert.deepEqual(s.to(one, from), [])
})

test('a turn that failed with the login makes no report, nudge or alert; a normal turn still reports', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const before = s.reports()
  const one = await startedLead(s, core, 'One')
  assert.ok(s.reports() > before, 'a normal turn reports')
  const reports = s.reports()
  const from = s.typed.length
  const seen = s.events.length
  await failedTurn(s, one)
  await s.advance(90 * MIN, 5000)
  assert.equal(s.reports(), reports)
  assert.deepEqual(s.to(one, from), [])
  const logs = s.events.slice(seen).filter((e) => e.kind !== 'status' && e.kind !== 'plan' &&/One lead|lead-one/.test(JSON.stringify(e)))
  assert.deepEqual(logs.map((e) => JSON.stringify(e)).filter((x) => !/stopped by the Claude login/.test(x)), [])
  assert.ok(!core.questions().some((q) => q.from === one))

  // Back, and still not nudged: it waits for the user's press.
  await loginBack(s, core)
  await s.advance(30 * MIN, 5000)
  assert.deepEqual(s.to(one, from), [])
  assert.equal(s.reports(), reports)
})

test('stopped leads are kept across a restart and nothing resumes without the explicit call', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  let core = await s.boot()
  assert.deepEqual(core.loginStopped(), [])
  const one = await startedLead(s, core, 'One')
  await failedTurn(s, one)
  assert.deepEqual(core.loginStopped(), [one])
  assert.deepEqual(core.resumeLoginStopped(), [], 'nothing resumes while the login is out')

  // A retask held for a stopped lead stays held when the login returns.
  assert.match(await s.retask(one, 'The second goal.'), /Claude login/)
  const from = s.typed.length
  await loginBack(s, core)
  await s.advance(10 * MIN, 5000)
  assert.deepEqual(s.to(one, from), [])
  assert.match(await s.retask(one, 'The third goal.'), /stopped by the Claude login/)
  assert.deepEqual(core.resumeLoginStopped(), [one])
  await s.advance(2000)
  assert.ok(s.to(one, from).some((x) => x.startsWith('/compact') && x.includes('The third goal.')))
  assert.deepEqual(core.loginStopped(), [])

  await s.advance(2000)
  await failedTurn(s, one)
  await s.stop()
  core = await s.boot()
  assert.deepEqual(core.loginStopped(), [one])
  await loginBack(s, core)
  const starts = s.started.length
  const again = await core.startLead('One', 'A goal.', 'sonnet', ESTIMATE)
  assert.ok('error' in again && again.queued, JSON.stringify(again))
  assert.match(again.error, /stopped by the Claude login/)
  await s.advance(10 * MIN, 5000)
  assert.equal(s.started.length, starts)
  assert.deepEqual(core.resumeLoginStopped(), [one])
  await s.advance(2 * MIN)
  assert.deepEqual(s.started.slice(starts), [one])
})

test('a first prompt waits while the login is out and is typed once it is back', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const lead = await core.startLead('One', 'A first goal.', 'sonnet', ESTIMATE)
  assert.ok(!('error' in lead), JSON.stringify(lead))
  writeFileSync(s.transcript(lead.id), '')
  s.fake.status = OUT
  await core.loginCheck()
  applyHook(lead.id, { hook_event_name: 'SessionStart', source: 'startup', transcript_path: s.transcript(lead.id) })
  await s.advance(5 * MIN, 5000)
  assert.deepEqual(s.to(lead.id), [])
  await loginBack(s, core)
  assert.equal(s.to(lead.id).filter((x) => x.includes('A first goal.')).length, 1)
})

test('an inbox answer for a lead waits while the login is out, and is kept if Jarvis closes first', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const one = await startedLead(s, core, 'One')
  const two = await startedLead(s, core, 'Two')
  for (const id of [one, two]) {
    applyHook(id, { hook_event_name: 'UserPromptSubmit', prompt: 'Go on.' })
    s.write(id, { type: 'user', message: { content: 'Go on.' } })
    await s.advance(1000)
    s.write(id, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Which database should I use?' }] } })
    applyHook(id, { hook_event_name: 'Stop' })
  }
  await s.advance(30 * MIN, 5000)
  const asked = (id: string): string => {
    const q = core.questions().find((x) => x.from === id)
    assert.ok(q, JSON.stringify(core.questions()))
    return q.id
  }
  const [first, second] = [asked(one), asked(two)]
  s.fake.status = OUT
  await core.loginCheck()
  const from = s.typed.length
  core.decideByUser(first, 'answer', 'Use the first one.')
  await s.advance(5 * MIN, 5000)
  assert.deepEqual(s.typed.slice(from), [])
  await loginBack(s, core)
  assert.equal(s.to(one, from).filter((x) => x.includes('via the inbox') && x.includes('Use the first one.')).length, 1)

  s.fake.status = OUT
  await core.loginCheck()
  const later = s.typed.length
  core.decideByUser(second, 'answer', 'Use the second one.')
  await s.stop()
  assert.deepEqual(s.to(two, later).filter((x) => x.includes('second one')), [])
  assert.match(readFileSync(join(s.dataDir, 'director-pending.jsonl'), 'utf8'), /Use the second one\./)
})

test('a dismissed list types nothing; a lead that is stopped or gone is dropped from it', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  let core = await s.boot()
  const one = await startedLead(s, core, 'One')
  const two = await startedLead(s, core, 'Two')
  const three = await startedLead(s, core, 'Three')
  for (const id of [one, two, three]) await failedTurn(s, id)
  await s.retask(one, 'The second goal.')
  await core.stopLeadAsUser(two)
  assert.deepEqual(core.loginStopped(), [one, three])
  await s.stop()
  rmSync(join(s.root, 'Three'), { recursive: true, force: true })
  core = await s.boot()
  assert.deepEqual(core.loginStopped(), [one])

  const queued = await core.startLead('One', 'A goal.', 'sonnet', ESTIMATE)
  assert.ok('error' in queued && queued.queued)
  await loginBack(s, core)
  const starts = s.started.length
  const from = s.typed.length
  assert.deepEqual(core.dismissLoginStopped(), [one])
  assert.deepEqual(core.loginStopped(), [])
  await s.advance(10 * MIN, 5000)
  assert.equal(s.started.length, starts)
  assert.deepEqual(s.typed.slice(from), [])
})
