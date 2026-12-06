// The offer to resume the leads a Claude login outage stopped: the real core and Director tools with a stand-in session
// host, a fake probe and a fake transcript reader, on a fake clock. Everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import type { DiscordItem } from '../src/main/discord.ts'
import { loginFailed, type LoginStatus } from '../src/main/claudeLogin.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

const MIN = 60_000
const ESTIMATE = { minutes: 6000, tokens: 5_000_000 }
const OUT: LoginStatus = { loggedIn: false, expiresAt: null }
const IN: LoginStatus = { loggedIn: true, expiresAt: null }
const CARRY = /login outage.*carry on/is

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-loginresume-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const names = ['One', 'Two']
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
  const phone: DiscordItem[] = []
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
      { repoDir, dataDir, profile, remote: false, createHost: create, readResources: () => ({ freeGb: 20, cpuPercent: 10, note: '' }), discordSend: async () => ({ ok: true }), notify: (item) => void phone.push(item), login },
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
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    if (!client) {
      const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
      client = new Client({ name: 'test', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
    }
    const out = await client.callTool({ name, arguments: args })
    return (out.content as { text: string }[])[0].text
  }
  const transcript = (id: string): string => join(root, `${id}.jsonl`)
  const write = (id: string, record: object): void => appendFileSync(transcript(id), `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`)
  const to = (id: string, from = 0): string[] => typed.slice(from).filter((x) => x.id === id).map((x) => x.text)
  const asked = () => phone.filter((i) => i.kind === 'question' && i.options.includes('Resume'))
  return { fake, started, typed, advance, boot, stop, tool, transcript, write, to, asked }
}

type Setup = Awaited<ReturnType<typeof setup>>
type Core = Awaited<ReturnType<Setup['boot']>>

const offers = (core: Core) => core.questions().filter((q) => q.kind === 'login' && q.from === 'login-resume')

async function startedLead(s: Setup, core: Core, project: string): Promise<string> {
  const lead = await core.startLead(project, 'A goal.', 'sonnet', ESTIMATE)
  assert.ok(!('error' in lead), JSON.stringify(lead))
  writeFileSync(s.transcript(lead.id), '')
  applyHook(lead.id, { hook_event_name: 'SessionStart', source: 'startup', transcript_path: s.transcript(lead.id) })
  await s.advance(2000)
  const prompt = s.to(lead.id).at(-1)!
  applyHook(lead.id, { hook_event_name: 'UserPromptSubmit', prompt })
  s.write(lead.id, { type: 'user', message: { content: prompt } })
  await s.advance(1000)
  s.write(lead.id, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'The work is going on.' }] } })
  applyHook(lead.id, { hook_event_name: 'Stop' })
  await s.advance(6000)
  return lead.id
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

test('the login coming back files one offer; nothing is typed or started without the press; Resume carries the leads on', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const one = await startedLead(s, core, 'One')
  const two = await startedLead(s, core, 'Two')
  await failedTurn(s, one)
  await failedTurn(s, two)
  assert.match(await s.tool('retask', { id: two, goal: 'The second goal.', estimate_minutes: 6000, estimate_tokens: 5_000_000, why: 'test' }), /Claude login/)
  assert.equal(offers(core).length, 0, 'no offer while out')
  const from = s.typed.length
  const starts = s.started.length

  await loginBack(s, core)
  assert.equal(offers(core).length, 1)
  const offer = offers(core)[0]
  assert.deepEqual(offer.options, ['Resume', 'Not now'])
  assert.match(offer.question, /One lead.*Two lead/)
  assert.equal(offer.default, null)
  assert.equal(s.asked().length, 1)
  assert.deepEqual(s.asked()[0], { kind: 'question', id: offer.id, project: 'Jarvis', urgency: 'now', question: offer.question, options: ['Resume', 'Not now'], approval: false })

  // Neither time, further probes, the Director nor words that are not a clear yes resume anything.
  await s.advance(90 * MIN, 5000)
  await core.loginCheck()
  assert.match(await s.tool('decide', { item: offer.id, decision: 'approve', comment: '' }), /Only Tester/)
  assert.match(await s.tool('decide', { item: offer.id, decision: 'answer', comment: 'Resume' }), /Only Tester/)
  core.answer(offer.id, 'Resume')
  core.decideFromDiscord(offer.id, 'approve', 'later', false)
  core.decideByUser(offer.id, 'answer', 'Maybe tomorrow.')
  await s.advance(5000)
  assert.deepEqual(s.typed.slice(from), [])
  assert.equal(s.started.length, starts)
  assert.deepEqual(core.loginStopped(), [one, two])
  assert.equal(offers(core).length, 1)
  assert.equal(s.asked().length, 1)

  const said = core.decideByUser(offer.id, 'answer', 'Resume')
  await s.advance(3000)
  assert.equal(offers(core).length, 0)
  assert.deepEqual(core.loginStopped(), [])
  assert.equal(s.to(one, from).filter((x) => CARRY.test(x)).length, 1, JSON.stringify(s.to(one, from)))
  assert.equal(s.to(one, from).length, 1)
  assert.ok(s.to(two, from).some((x) => x.startsWith('/compact')), JSON.stringify(s.to(two, from)))
  assert.ok(!s.to(two, from).some((x) => CARRY.test(x)), 'a lead with a held goal of its own gets no carry-on')
  assert.match(said, /One lead.*told to carry on/)
  await core.loginCheck()
  assert.equal(offers(core).length, 0)
})

test('Not now types nothing and forgets the list', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const one = await startedLead(s, core, 'One')
  await failedTurn(s, one)
  await loginBack(s, core)
  const from = s.typed.length
  assert.equal(core.answerByUser(offers(core)[0].id, 'Not now'), true)
  await s.advance(30 * MIN, 5000)
  await core.loginCheck()
  assert.deepEqual(s.typed.slice(from), [])
  assert.deepEqual(core.loginStopped(), [])
  assert.equal(offers(core).length, 0)
})

test('going out again closes the offer and keeps the list; a plain yes from the phone resumes the next one', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const one = await startedLead(s, core, 'One')
  await failedTurn(s, one)
  await loginBack(s, core)
  const old = offers(core)[0].id
  const from = s.typed.length

  s.fake.status = OUT
  await core.loginCheck()
  assert.equal(offers(core).length, 0)
  assert.match(core.decideByUser(old, 'answer', 'Resume'), /No inbox item/)
  assert.deepEqual(core.resumeLoginStopped(), [])
  await s.advance(5000)
  assert.deepEqual(s.typed.slice(from), [])
  assert.deepEqual(core.loginStopped(), [one])

  await loginBack(s, core)
  assert.equal(offers(core).length, 1)
  assert.equal(s.asked().length, 2)
  core.decideFromDiscord(offers(core)[0].id, 'approve', '', false)
  await s.advance(3000)
  assert.equal(s.to(one, from).filter((x) => CARRY.test(x)).length, 1)
})

test('at start the offer is made once; an ended session is not resumed and the answer says so', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  let core = await s.boot()
  const one = await startedLead(s, core, 'One')
  await failedTurn(s, one)
  await s.stop()
  s.fake.status = IN
  core = await s.boot()
  assert.equal(offers(core).length, 1)
  assert.equal(s.asked().length, 1)
  await s.stop()
  core = await s.boot()
  assert.equal(offers(core).length, 1)
  assert.equal(s.asked().length, 1)

  const from = s.typed.length
  const starts = s.started.length
  const said = core.decideByUser(offers(core)[0].id, 'answer', 'Resume')
  assert.match(said, /session has ended.*no way to resume/)
  await s.advance(2 * MIN)
  assert.deepEqual(s.typed.slice(from), [])
  assert.equal(s.started.length, starts)
  assert.equal(offers(core).length, 0)
})

test('a plan pause still holds: Resume types nothing into a lead and says why', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const one = await startedLead(s, core, 'One')
  await failedTurn(s, one)
  await loginBack(s, core)
  core.pausePlan('user')
  await s.advance(3000)
  const from = s.typed.length
  const said = core.decideByUser(offers(core)[0].id, 'answer', 'Resume')
  await s.advance(10_000)
  assert.match(said, /not told.*paused/)
  assert.deepEqual(s.to(one, from), [])
})
