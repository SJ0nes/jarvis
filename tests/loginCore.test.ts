// The wiring of the Claude login watch in core.ts: the real core with a stand-in session host, a fake probe and a fake
// transcript reader, on a fake clock. Everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { applyHook } from '../src/main/status.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import type { LoginStatus } from '../src/main/claudeLogin.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

const MIN = 60_000
const DAY = 86_400_000
const OUT = /login has stopped working/
const BACK = /login is back/

function failedAt(lines: string[], since = 0): number | null {
  let newest: number | null = null
  for (const line of lines) {
    try {
      const r = JSON.parse(line) as { error?: string; timestamp?: string }
      const at = Date.parse(r.timestamp ?? '')
      if (r.error === 'authentication_failed' && at >= since && (newest === null || at > newest)) newest = at
    } catch {
      /* not a record */
    }
  }
  return newest
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-login-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const project = join(root, 'One')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), project]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([repoDir, project].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) }))
  writeFileSync(join(mapDir, 'Projects', 'One.md'), `---\nfolder: '${project}'\n---\n\n# One\n`)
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
  const events: CoreEvent[] = []
  const discord: string[] = []
  const fake = { calls: 0, status: { loggedIn: true, expiresAt: null } as LoginStatus, probe: null as (() => Promise<LoginStatus>) | null }
  const login = {
    probe: (): Promise<LoginStatus> => {
      fake.calls++
      return fake.probe ? fake.probe() : Promise.resolve(fake.status)
    },
    failedAt
  }
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24], remoteName: '', directorModel: 'fable' }
  let live: Awaited<ReturnType<typeof createCore>> | null = null
  const stop = async (): Promise<void> => {
    await live?.shutdown()
    live = null
    stopDirectorTools()
  }
  const boot = async (withLogin = true) => {
    live = await createCore(
      {
        repoDir, dataDir, profile, remote: false, createHost: create,
        readResources: () => ({ freeGb: 20, cpuPercent: 10, note: '' }),
        discordSend: async (text) => {
          discord.push(text)
          return { ok: true }
        },
        ...(withLogin ? { login } : {})
      },
      (e) => void events.push(e)
    )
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
  const transcript = (id: string): string => join(root, `${id}.jsonl`)
  const fail = (id: string): void => appendFileSync(transcript(id), `${JSON.stringify({ type: 'assistant', isApiErrorMessage: true, error: 'authentication_failed', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Please run /login' }] } })}\n`)
  const replies = (re: RegExp): number => events.filter((e) => e.kind === 'reply' && re.test(e.text)).length
  const posted = (re: RegExp): number => discord.filter((x) => re.test(x)).length
  return { dataDir, events, discord, fake, advance, boot, stop, transcript, fail, replies, posted }
}

type Setup = Awaited<ReturnType<typeof setup>>
type Core = Awaited<ReturnType<Setup['boot']>>
const items = (core: Core) => core.questions().filter((q) => q.kind === 'login')

/** A lead with its first goal taken, so a failed turn can be played into it. */
async function startedLead(s: Setup, core: Core): Promise<string> {
  const lead = await core.startLead('One', 'A goal.', 'sonnet', { minutes: 6000, tokens: 5_000_000 })
  assert.ok(!('error' in lead), JSON.stringify(lead))
  writeFileSync(s.transcript(lead.id), '')
  applyHook(lead.id, { hook_event_name: 'SessionStart', source: 'startup', transcript_path: s.transcript(lead.id) })
  await s.advance(2000)
  return lead.id
}

async function failedTurn(s: Setup, id: string): Promise<void> {
  applyHook(id, { hook_event_name: 'UserPromptSubmit', prompt: 'Go on.' })
  await s.advance(1000)
  s.fail(id)
  applyHook(id, { hook_event_name: 'StopFailure' })
  await s.advance(3000)
}

test('without the login option nothing is read, saved or said', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot(false)
  await s.advance(2 * MIN)
  assert.equal(core.login().loggedIn, null)
  assert.equal((await core.loginCheck()).loggedIn, null)
  assert.equal(s.fake.calls, 0)
  assert.equal(existsSync(join(s.dataDir, 'login.json')), false)
  assert.equal(items(core).length, 0)
})

test('the login is probed at start and every 30 minutes, one probe at a time', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  await s.advance(1000)
  assert.equal(s.fake.calls, 1)
  assert.equal(core.login().loggedIn, true)
  await s.advance(29 * MIN, 10_000)
  assert.equal(s.fake.calls, 1)
  await s.advance(MIN, 10_000)
  assert.equal(s.fake.calls, 2)
  await s.advance(30 * MIN, 10_000)
  assert.equal(s.fake.calls, 3)

  let answer: (v: LoginStatus) => void = () => {}
  s.fake.probe = () => new Promise((r) => (answer = r))
  const both = [core.loginCheck(), core.loginCheck()]
  assert.equal(s.fake.calls, 4)
  answer({ loggedIn: true, expiresAt: null })
  await Promise.all(both)
})

test('a failed lead turn gives a probe and one notice; repeats and a restart give none; login back clears it', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  let core = await s.boot()
  const id = await startedLead(s, core)
  const before = s.fake.calls
  s.fake.status = { loggedIn: false, expiresAt: null }
  await failedTurn(s, id)
  assert.equal(s.fake.calls, before + 1)
  assert.equal(core.login().loggedIn, false)
  assert.equal(items(core).length, 1)
  assert.equal(items(core)[0].from, 'login')
  assert.equal(s.replies(OUT), 1)
  assert.equal(s.posted(OUT), 1)

  for (let hour = 0; hour < 2; hour++) {
    await s.advance(60 * MIN, 30_000)
    await failedTurn(s, id)
  }
  assert.equal(items(core).length, 1)
  assert.equal(s.replies(OUT), 1)
  assert.equal(s.posted(OUT), 1)

  await s.stop()
  core = await s.boot()
  await s.advance(2 * MIN)
  assert.equal(core.login().loggedIn, false)
  assert.equal(items(core).length, 1)
  assert.equal(s.replies(OUT), 1)
  assert.equal(s.posted(OUT), 1)

  s.fake.status = { loggedIn: true, expiresAt: null }
  assert.equal((await core.loginCheck()).loggedIn, true)
  // The outage notice is gone; the lead it stopped is offered for resume.
  assert.deepEqual(items(core).map((q) => q.from), ['login-resume'])
  assert.equal(s.replies(BACK), 1)
  assert.equal(s.posted(BACK), 0)
  await core.loginCheck()
  assert.equal(s.replies(BACK), 1)
})

test('a login failure in the Director transcript is seen, although its failed turn ends in no status change', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  assert.equal(core.startDirector(), null)
  writeFileSync(s.transcript('director'), '')
  applyHook('director', { hook_event_name: 'SessionStart', source: 'startup', transcript_path: s.transcript('director') })
  await s.advance(3000)
  applyHook('director', { hook_event_name: 'UserPromptSubmit', prompt: 'Hello.' })
  await s.advance(1000)
  s.fake.status = { loggedIn: false, expiresAt: null }
  s.fail('director')
  applyHook('director', { hook_event_name: 'StopFailure' })
  await s.advance(20_000)
  assert.equal(s.fake.calls, 2)
  assert.equal(s.replies(OUT), 1)
  assert.equal(s.posted(OUT), 1)
  assert.equal(items(core).length, 1)
})

test('a failure the status does not see stays out until a desk sign-in; only the user clears its notice', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const id = await startedLead(s, core)
  await failedTurn(s, id)
  assert.equal((await core.loginCheck()).loggedIn, false)
  await failedTurn(s, id)
  assert.equal(s.replies(OUT), 1)
  assert.equal(s.posted(OUT), 1)
  assert.equal(s.replies(BACK), 0)

  const notice = items(core)[0].id
  for (const words of ['ok', 'approve', 'no']) core.answer(notice, words)
  assert.deepEqual(items(core).map((q) => q.id), [notice])

  core.loginSignedIn()
  assert.equal((await core.loginCheck()).loggedIn, true)
  assert.equal(s.replies(BACK), 1)
})

test('a logged-in answer asked for before the failure is not taken as the login coming back', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const id = await startedLead(s, core)
  let answer: (v: LoginStatus) => void = () => {}
  s.fake.probe = () => new Promise((r) => (answer = r))
  const check = core.loginCheck()
  await failedTurn(s, id)
  s.fake.probe = null
  s.fake.status = { loggedIn: false, expiresAt: null }
  answer({ loggedIn: true, expiresAt: null })
  assert.equal((await check).loggedIn, false)
  assert.equal(s.replies(BACK), 0)
})

test('each expiry warning is given once, on the desk only; n/a and a rejected probe change nothing', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  s.fake.status = { loggedIn: true, expiresAt: Date.now() + DAY + 30 * MIN }
  const core = await s.boot()
  await s.advance(2 * MIN)
  assert.equal(items(core).length, 1)
  assert.match(items(core)[0].question, /expires within 3 days/)
  await s.advance(40 * MIN, 30_000)
  assert.equal(items(core).length, 2)
  assert.ok(items(core).some((q) => /expires within 1 day/.test(q.question)))
  await s.advance(40 * MIN, 30_000)
  assert.equal(items(core).length, 2)
  assert.equal(s.discord.length, 0)
  assert.equal(s.replies(/Claude login/), 0)

  s.fake.status = { na: 'A fixed reason.' }
  const na = await core.loginCheck()
  assert.equal(na.loggedIn, true)
  assert.equal(na.na, 'A fixed reason.')
  s.fake.probe = () => Promise.reject(new Error('account-detail-never-shown'))
  const rejected = await core.loginCheck()
  assert.equal(rejected.loggedIn, true)
  assert.match(rejected.na ?? '', /could not be read/)
  assert.equal(items(core).length, 2)
  assert.equal(s.discord.length, 0)
  assert.doesNotMatch(JSON.stringify(s.events) + readFileSync(join(s.dataDir, 'login.json'), 'utf8'), /account-detail-never-shown/)

  const warning = items(core)[0].id
  assert.equal(core.decideByUser(warning, 'answer', 'Later this week.'), 'Acknowledged.')
  assert.equal(items(core).length, 1)
})
