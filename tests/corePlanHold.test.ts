// The wiring of the plan hold in core.ts: the real core with a stand-in session host (no claude, no PTY) and a
// stand-in resource reader. Everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { applyHook, loadPlanLimits } from '../src/main/status.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import type { LoginStatus } from '../src/main/claudeLogin.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

async function setup(t: TestContext, extra: Partial<Profile> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-planhold-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const names = ['One', 'Two']
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...names.map((n) => join(root, n))]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [repoDir, ...names.map((n) => join(root, n))]
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted.map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) }))
  for (const n of names) writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${join(root, n)}'\n---\n\n# ${n}\n`)
  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const advance = async (ms: number): Promise<void> => {
    for (let done = 0; done < ms; done += 500) {
      t.mock.timers.tick(500)
      await new Promise((r) => setImmediate(r))
    }
  }
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  const events: CoreEvent[] = []
  let hostDeps: Parameters<typeof createHost>[0] | null = null
  const create: typeof createHost = (deps) => {
    hostDeps = deps
    return {
      start: (spec) => void sessions.set(spec.id, spec),
      write: (id) => sessions.has(id),
      send: async (id, text) => {
        sent.push({ id, text })
        return sessions.has(id)
      },
      stop: async (id) => void sessions.delete(id),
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
  /** The session dies on its own. */
  const exit = (id: string): void => {
    sessions.delete(id)
    hostDeps?.onExit?.(id, 1, { requested: false, tail: '' })
  }
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24], remoteName: '', directorModel: 'fable', ...extra }
  const state = { freeGb: 20 }
  const opts = { remoteResume: false, login: undefined as { probe: () => Promise<LoginStatus>; failedAt: () => number | null } | undefined }
  const boot = () => createCore({ repoDir, dataDir, profile, remote: false, remoteResume: opts.remoteResume, ...(opts.login ? { login: opts.login } : {}), createHost: create,readResources: () => ({ freeGb: state.freeGb, cpuPercent: 10, note: '' }) }, (e) => void events.push(e))
  const cleanup = async (core: Awaited<ReturnType<typeof boot>>): Promise<void> => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  }
  const queued = (): { id: string; project: string }[] => (existsSync(join(dataDir, 'queue.json')) ? (JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')) as { items: { id: string; project: string }[] }).items : [])
  const replies = (): string[] => events.flatMap((e) => (e.kind === 'reply' ? [e.text] : []))
  const plans = () => events.flatMap((e) => (e.kind === 'plan' ? [e.plan] : []))
  return { dataDir, sessions, sent, state, opts, boot, cleanup, advance, queued, replies, plans, exit }
}

const estimate = { minutes: 10, tokens: 1000 }

test('a plan hold queues starts, holds the queue through a resource recovery, queues a retask, and resume releases it', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await s.cleanup(core)
  })

  assert.equal(core.resumePlan(), 'Nothing is paused.')
  assert.equal(core.plan().held, false)
  assert.match(core.plan().readingNote ?? '', /^n\/a: no plan reading yet/)
  assert.equal(core.plan().queuedHeld, 0)

  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))

  const line = core.pausePlan('user')
  assert.match(line, /paused/i)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().by, 'user')
  assert.ok(existsSync(join(s.dataDir, 'plan-hold.json')))

  // A start during the hold is queued, not spawned.
  const refused = await core.startLead('Two', 'Another goal.', 'sonnet', estimate)
  assert.ok('error' in refused)
  assert.match(refused.error, /paused/i)
  assert.match(refused.error, /queued it as s1/)
  assert.equal(refused.queued, 's1')
  assert.equal(s.sessions.has('lead-two'), false)
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])
  // The same start again merges, and the plan message beats the resource message when both hold.
  s.state.freeGb = 1
  await s.advance(10_000)
  const again = await core.startLead('two', 'Another goal.', 'sonnet', estimate)
  assert.ok('error' in again)
  assert.match(again.error, /paused/i)
  assert.doesNotMatch(again.error, /short of resources/)
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])
  assert.equal(core.plan().queuedHeld, 1)

  // The resource hold lifts and the queue ticks: nothing fires.
  s.state.freeGb = 20
  await s.advance(200_000)
  assert.equal(s.sessions.has('lead-two'), false, 'a queued start fired during the plan hold')
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])

  // Retask is accepted and queued: nothing is typed into the lead while the hold stands.
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const answer = (await client.callTool({ name: 'retask', arguments: { id: first.id, goal: 'A new goal.', estimate_minutes: 10, estimate_tokens: 1000, why: 'test' } })) as { content: { text: string }[] }
  assert.match(answer.content[0].text, /queued and will be typed when Tester resumes/)
  assert.equal(s.sent.filter((x) => x.id === first.id && /New goal from Jarvis|\/compact/.test(x.text)).length, 0, 'the goal or /compact was typed into the lead during the hold')

  const resumed = core.resumePlan()
  assert.match(resumed, /s1/)
  assert.match(resumed, new RegExp(`New goals typed now: ${first.id}`))
  assert.equal(core.plan().held, false)
  for (let i = 0; i < 20 && !s.sessions.has('lead-two'); i++) await s.advance(500)
  assert.ok(s.sessions.has('lead-two'), 'the queued start did not fire after resume')
  await s.advance(1000)
  assert.deepEqual(s.queued(), [])
  assert.equal(core.resumePlan(), 'Nothing is paused.')
})

test('the plan hold survives a restart', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const first = await s.boot()
  assert.match(first.pausePlan('director'), /paused/i)
  assert.equal(first.plan().reason, 'Paused by Jarvis.')
  await first.shutdown()
  const second = await s.boot()
  t.after(() => s.cleanup(second))
  assert.equal(second.plan().held, true)
  assert.equal(second.plan().reason, 'Paused by Jarvis.')
  assert.ok('error' in (await second.startLead('One', 'A goal.', 'sonnet', estimate)))
  assert.equal(s.sessions.has('lead-one'), false)
  assert.match(second.resumePlan(), /resumed|carry on|lifted/i)
  assert.equal(second.plan().held, false)
  assert.equal(readFileSync(join(s.dataDir, 'plan-hold.json'), 'utf8'), 'null')
  assert.equal(existsSync(join(s.dataDir, 'plan-hold.json.tmp')), false)
})

for (const bad of ['{not json', '{"by":"nobody"}', '[]', '']) {
  test(`a hold file holding ${JSON.stringify(bad)} keeps everything paused and tells the user once`, { timeout: 60_000 }, async (t) => {
    const s = await setup(t)
    writeFileSync(join(s.dataDir, 'plan-hold.json'), bad)
    const core = await s.boot()
    assert.equal(core.plan().held, true, `dropped a hold file holding: ${bad}`)
    assert.equal(core.plan().by, 'user')
    assert.match(core.plan().reason ?? '', /could not be read, so everything stays paused until you resume/)
    const refused = await core.startLead('One', 'A goal.', 'sonnet', estimate)
    assert.ok('error' in refused)
    assert.equal(s.sessions.has('lead-one'), false)
    await s.advance(65_000)
    assert.equal(s.replies().filter((r) => /could not be read/.test(r)).length, 1)
    await s.advance(65_000)
    assert.equal(s.replies().filter((r) => /could not be read/.test(r)).length, 1)
    // It is rewritten as a valid hold, so a second restart holds without crying wolf.
    assert.equal((JSON.parse(readFileSync(join(s.dataDir, 'plan-hold.json'), 'utf8')) as { by: string }).by, 'user')
    await s.cleanup(core)
  })
}

test('a lifted hold file (null) stays lifted without a notice', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  writeFileSync(join(s.dataDir, 'plan-hold.json'), 'null')
  const core = await s.boot()
  assert.equal(core.plan().held, false)
  await s.advance(5000)
  assert.equal(s.replies().filter((r) => /could not be read/.test(r)).length, 0)
  await s.cleanup(core)
})

/** A saved plan reading and a queue of one start due now, in place before the core boots. */
function seed(t: TestContext, dataDir: string, usedPct: number, queuedStarts: number): void {
  const file = join(dataDir, 'plan-limits.json')
  writeFileSync(file, JSON.stringify({ fiveHour: { usedPct, resetsAt: Date.now() + 3 * 3_600_000 }, sevenDay: null, at: Date.now() }))
  // The saved reading is module-wide state: leave a low one for the tests after this one.
  t.after(() => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 1, resetsAt: Date.now() + 3 * 3_600_000 }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  })
  const items = Array.from({ length: queuedStarts }, (_, i) => ({ id: `s${i + 1}`, project: 'One', goal: 'A goal.', model: 'sonnet', effort: '', estimate, startAt: Date.now() - 1000, tries: 0 }))
  writeFileSync(join(dataDir, 'queue.json'), JSON.stringify({ next: queuedStarts + 1, items }))
}

/** Tonight's replay: a 5-hour hold from 88%, hard at 94%, a restart, the window resetting, then a fresh low reading. */
async function replayReset(t: TestContext, userPause: boolean) {
  const s = await setup(t)
  const file = join(s.dataDir, 'plan-limits.json')
  const hour = 3_600_000
  const resetsAt = Date.now() + 3 * hour
  let windowEnds = resetsAt
  const put = (usedPct: number, at: number): void => {
    // Claude Code sends both windows; the self-lift needs a known weekly reading under its line.
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct, resetsAt: windowEnds }, sevenDay: { usedPct: 30, resetsAt: Date.now() + 5 * 24 * hour }, at }))
    loadPlanLimits(file)
  }
  t.after(() => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 1, resetsAt: Date.now() + 3 * hour }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  })
  put(88, Date.now())
  writeFileSync(join(s.dataDir, 'queue.json'), JSON.stringify({ next: 2, items: [{ id: 's1', project: 'One', goal: 'A goal.', model: 'sonnet', effort: '', estimate, startAt: Date.now() - 1000, tries: 0 }] }))
  const first = await s.boot()
  await s.advance(65_000)
  assert.equal(first.plan().held, true)
  assert.equal(first.plan().by, 'reserve')
  put(94, Date.now())
  await s.advance(65_000)
  assert.equal(first.plan().hard, true)
  if (userPause) first.pausePlan('user')
  await first.shutdown()
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  assert.equal(core.startDirector(), null)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().hard, true)
  const toDirector = (): string => s.sent.filter((x) => x.id === 'director').map((x) => x.text).join('\n')
  // The clock passes the reset with the old 94% reading still the latest: no lift, no new hold, the Director is told.
  await s.advance(3 * hour + 120_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().resetTold, true)
  assert.equal(s.sessions.has('lead-one'), false)
  assert.match(toDirector(), /limit has reset/)
  assert.match(toDirector(), /Live reading: n\/a/)
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])
  // A fresh low reading taken after the reset.
  windowEnds = Date.now() + 5 * hour
  put(9, Date.now())
  await s.advance(65_000)
  return { s, core, toDirector }
}

test('a 5-hour reserve hold lifts itself on a fresh low reading after the reset: queue released, Director woken', { timeout: 300_000 }, async (t) => {
  const { s, core, toDirector } = await replayReset(t, false)
  assert.equal(core.plan().held, false)
  assert.equal(readFileSync(join(s.dataDir, 'plan-hold.json'), 'utf8'), 'null')
  for (let i = 0; i < 20 && !s.sessions.has('lead-one'); i++) await s.advance(500)
  assert.ok(s.sessions.has('lead-one'), 'the queued start was not released')
  assert.match(toDirector(), /Jarvis lifted the reserve hold/)
  assert.match(toDirector(), /lifts the hold itself on the next fresh reading under where winding down starts/)
  assert.equal(s.replies().filter((r) => /Jarvis lifted the reserve hold/.test(r)).length, 1)
})

test('a user pause during a reserve hold blocks the self-lift, also after a restart', { timeout: 300_000 }, async (t) => {
  const { s, core } = await replayReset(t, true)
  assert.equal(core.plan().held, true)
  assert.equal(s.sessions.has('lead-one'), false)
  assert.equal(s.replies().filter((r) => /Jarvis lifted/.test(r)).length, 0)
  assert.match(core.resumePlan(), /resumed/i)
})

test('a 5-hour hold hardened by the weekly reading neither wakes the Director nor lifts at the 5-hour reset', { timeout: 300_000 }, async (t) => {
  const s = await setup(t)
  const file = join(s.dataDir, 'plan-limits.json')
  const hour = 3_600_000
  let windowEnds = Date.now() + 3 * hour
  let week = 30
  const put = (usedPct: number): void => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct, resetsAt: windowEnds }, sevenDay: { usedPct: week, resetsAt: Date.now() + 5 * 24 * hour }, at: Date.now() }))
    loadPlanLimits(file)
  }
  t.after(() => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 1, resetsAt: Date.now() + 3 * hour }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  })
  put(88)
  writeFileSync(join(s.dataDir, 'queue.json'), JSON.stringify({ next: 2, items: [{ id: 's1', project: 'One', goal: 'A goal.', model: 'sonnet', effort: '', estimate, startAt: Date.now() - 1000, tries: 0 }] }))
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  await s.advance(65_000)
  assert.equal(core.plan().by, 'reserve')
  // The 5-hour reading stays under its hard line; the weekly one passes its own.
  week = 99
  put(85)
  await s.advance(65_000)
  assert.equal(core.plan().hard, true)
  assert.equal(core.startDirector(), null)
  const toDirector = (): string => s.sent.filter((x) => x.id === 'director').map((x) => x.text).join('\n')
  await s.advance(3 * hour + 120_000)
  windowEnds = Date.now() + 5 * hour
  put(9)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().resetTold, true)
  assert.doesNotMatch(toDirector(), /limit has reset/)
  assert.equal(s.sessions.has('lead-one'), false)
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])
})

test('a set reserve line holds at the wind-down point and goes hard at the line', { timeout: 60_000 }, async (t) => {
  const s = await setup(t, { planReserve: { fivePct: 80, fiveWindPct: 70 } })
  seed(t, s.dataDir, 72, 1)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  const { soft, hard, line } = core.plan().five
  assert.deepEqual({ soft, hard, line }, { soft: 70, hard: 80, line: 80 })
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().hard, false)
  assert.equal(core.plan().reason, 'The 5-hour reading is at 72%, past 70%, where winding down starts so leads stop by the reserve line of 80%.')
  assert.equal(s.sessions.has('lead-one'), false)
  // After a resume the 72% reading does not hold again: only the stop line of 80% does.
  assert.doesNotMatch(core.resumePlan(), /will come back/)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
  const file = join(s.dataDir, 'plan-limits.json')
  writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 80, resetsAt: Date.now() + 3 * 3_600_000 }, sevenDay: null, at: Date.now() }))
  loadPlanLimits(file)
  await s.advance(65_000)
  assert.equal(core.plan().hard, true)
})

/** A weekly line of 98 with the wind-down at 95, a start queued for later (so there is something to hold), and a way to put a weekly reading. */
async function weekSetup(t: TestContext, planReserve: Profile['planReserve'] = { weekPct: 98, weekWindPct: 95 }) {
  const s = await setup(t, { planReserve })
  const file = join(s.dataDir, 'plan-limits.json')
  const hour = 3_600_000
  const put = (week: number, five = 10): void => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: five, resetsAt: Date.now() + 3 * hour }, sevenDay: { usedPct: week, resetsAt: Date.now() + 5 * 24 * hour }, at: Date.now() }))
    loadPlanLimits(file)
  }
  t.after(() => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 1, resetsAt: Date.now() + 3 * hour }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  })
  put(90)
  writeFileSync(join(s.dataDir, 'queue.json'), JSON.stringify({ next: 2, items: [{ id: 's1', project: 'One', goal: 'A goal.', model: 'sonnet', effort: '', estimate, startAt: Date.now() + 100 * hour, tries: 0 }] }))
  return { s, put }
}

test('a set weekly wind-down point holds at that point and not below it', { timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  assert.deepEqual({ soft: core.plan().week.soft, hard: core.plan().week.hard, line: core.plan().week.line }, { soft: 95, hard: 98, line: 98 })
  put(94)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
  put(95)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().hard, false)
})

test('after a resume at the wind-down point the hold returns only at the stop line', { timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  put(95)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.doesNotMatch(core.resumePlan(), /will come back/)
  for (const pct of [96, 97]) {
    put(pct)
    await s.advance(65_000)
    assert.equal(core.plan().held, false, `held again at ${pct}%`)
  }
  put(98)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().hard, true)
})

test('the resume marker survives a restart', { timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const first = await s.boot()
  put(95)
  await s.advance(65_000)
  assert.equal(first.plan().held, true)
  first.resumePlan()
  assert.deepEqual(JSON.parse(readFileSync(join(s.dataDir, 'plan-resumed.json'), 'utf8')), { week: 95 })
  await first.shutdown()
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  put(96)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
  put(98)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
})

test('a new wind-down point set after a resume holds again at that point', { timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  put(95)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  core.resumePlan()
  put(96)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
  assert.match(await d.reserve({ weekWindPct: 96 }), /Weekly: reserve line 98% \(set\); wind-down 96% \(set\)/)
  assert.equal(existsSync(join(s.dataDir, 'plan-resumed.json')) ? readFileSync(join(s.dataDir, 'plan-resumed.json'), 'utf8') : '{}', '{}')
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
})

test('a wind-down point above the line is refused and nothing is saved', { timeout: 60_000 }, async (t) => {
  const { s } = await weekSetup(t)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  assert.match(core.setReserve({ weekWindPct: 99 }).join(' '), /from 1 up to the reserve line of 98%/)
  // A line set in the same change is the one it is checked against.
  assert.match(core.setReserve({ weekPct: 90, weekWindPct: 92 }).join(' '), /from 1 up to the reserve line of 90%/)
  assert.match(await d.reserve({ weekWindPct: 99 }), /^Not changed: .*from 1 up to the reserve line of 98%/)
  assert.match(await d.reserve({ weekWindPct: 0 }), /^Not changed: /)
  assert.equal(existsSync(join(s.dataDir, 'profile.json')), false)
  assert.deepEqual(core.profile().planReserve, { weekPct: 98, weekWindPct: 95 })
  assert.deepEqual(core.setReserve({ weekPct: 90, weekWindPct: 85 }), [])
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { weekPct: 90, weekWindPct: 85 })
})

test('a 5-hour hold lifts itself after the reset with the weekly reading between the resumed point and its stop line', { timeout: 300_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  put(95)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  core.resumePlan()
  put(96, 91)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().five.pct, 91)
  await s.advance(3 * 3_600_000 + 120_000)
  put(96, 3)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
})

test('changing the weekly line leaves the 5-hour wind-down point alone', { timeout: 60_000 }, async (t) => {
  const { s } = await weekSetup(t, { fiveWindPct: 85, weekPct: 98 })
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  assert.deepEqual(core.setReserve({ weekPct: 90 }), [])
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { fiveWindPct: 85, weekPct: 90 })
})

const marker = (dataDir: string): unknown => JSON.parse(readFileSync(join(dataDir, 'plan-resumed.json'), 'utf8'))

test('a line change keeps the resume marker while the wind-down point is set; moving the point clears it', { timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  put(95)
  await s.advance(65_000)
  core.resumePlan()
  assert.deepEqual(marker(s.dataDir), { week: 95 })
  assert.deepEqual(core.setReserve({ weekPct: 97 }), [])
  assert.deepEqual(marker(s.dataDir), { week: 95 })
  assert.deepEqual(core.setReserve({ weekWindPct: 90 }), [])
  assert.deepEqual(marker(s.dataDir), {})
})

test('lowering a line under a set wind-down point drops the point and clears that window\'s resume marker', { timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  put(95)
  await s.advance(65_000)
  core.resumePlan()
  assert.deepEqual(marker(s.dataDir), { week: 95 })
  assert.deepEqual(core.setReserve({ weekPct: 90 }), [])
  assert.equal(core.reserveSettings().week.windSet, null)
  assert.deepEqual(marker(s.dataDir), {})
})

test('a line change clears the resume marker when the wind-down point is not set (it is the line)',{ timeout: 60_000 }, async (t) => {
  const { s, put } = await weekSetup(t, { weekPct: 98 })
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  put(98)
  await s.advance(65_000)
  core.resumePlan()
  assert.deepEqual(marker(s.dataDir), { week: 98 })
  assert.deepEqual(core.setReserve({ weekPct: 97 }), [])
  assert.deepEqual(marker(s.dataDir), {})
})

test('plan_reserve reads, sets and clears the wind-down point, and lowering the line under it drops it', { timeout: 60_000 }, async (t) => {
  const { s } = await weekSetup(t, undefined)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  assert.match(await d.reserve(), /Weekly: reserve line 98% \(set\); wind-down 95% \(set\)/)
  assert.match(await d.reserve({ weekWindPct: null }), /Weekly: reserve line 98% \(set\); wind-down 98% \(not set: the line\)/)
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { weekPct: 98 })
  assert.match(await d.reserve({ weekWindPct: 95 }), /wind-down 95% \(set\)/)
  const lowered = await d.reserve({ weekPct: 90 })
  assert.match(lowered, /Weekly: reserve line 90% \(set\); wind-down 90% \(not set: the line\)/)
  assert.match(lowered, /wind-down point of 95% was above the new line of 90%/)
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { weekPct: 90 })
  assert.equal(core.reserveSettings().week.windSet, null)
})

/** A Director MCP client on a booted core. */
async function director(dataDir: string) {
  const client = new Client({ name: 'test', version: '1' })
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const reserve = async (args: Record<string, unknown> = {}): Promise<string> => ((await client.callTool({ name: 'plan_reserve', arguments: args })) as { content: { text: string }[] }).content[0].text
  return { client, reserve }
}
const savedProfile = (dataDir: string): Profile => JSON.parse(readFileSync(join(dataDir, 'profile.json'), 'utf8')) as Profile

test('plan_reserve reads, sets and clears the reserve lines, live and in the saved profile', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })

  const read = await d.reserve()
  assert.match(read, /5-hour: reserve line 80% \(the default, ratio not learned yet\); wind-down 80% \(not set: the line\)/)
  assert.match(read, /Weekly: reserve line 90% \(the default, ratio not learned yet\); wind-down 90% \(not set: the line\)/)
  assert.doesNotMatch(read, /Saved|hold/)
  assert.equal(existsSync(join(s.dataDir, 'profile.json')), false, 'reading wrote the profile')

  const before = s.plans().length
  const set = await d.reserve({ fivePct: 75 })
  assert.match(set, /^Saved\. 5-hour: reserve line 75% \(set\); wind-down 75% \(not set: the line\)/)
  assert.match(set, /Weekly: reserve line 90% \(the default/)
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { fivePct: 75 })
  assert.equal(core.plan().five.line, 75)
  assert.equal(core.plan().five.soft, 75)
  assert.equal(s.plans().length, before + 1)
  assert.equal(s.plans().at(-1)?.five.line, 75)

  // A field left out is unchanged.
  await d.reserve({ weekPct: 92 })
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { fivePct: 75, weekPct: 92 })
  assert.deepEqual(core.reserveSettings(), { five: { set: 75, line: 75, soft: 75, learned: false, windSet: null }, week: { set: 92, line: 92, soft: 92, learned: false, windSet: null } })

  await d.reserve({ fivePct: null })
  assert.deepEqual(savedProfile(s.dataDir).planReserve, { weekPct: 92 })
  assert.equal(core.plan().five.line, 80)
  await d.reserve({ weekPct: null })
  assert.equal('planReserve' in savedProfile(s.dataDir), false)
  assert.equal('planReserve' in core.profile(), false)
  assert.equal(core.plan().week.line, 90)
})

test('an invalid reserve line, or a profile that cannot be saved, changes and writes nothing', { timeout: 60_000 }, async (t) => {
  const s = await setup(t, { planReserve: { fivePct: 80 } })
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })

  for (const bad of [{ fivePct: 49 }, { fivePct: 99 }, { weekPct: 80.5 }, { fivePct: 70, weekPct: 10 }]) {
    assert.match(await d.reserve(bad), /^Not changed: .*whole number from 50 to 98/, JSON.stringify(bad))
  }
  // The screen's setter shares the check, whatever type arrives.
  assert.match(core.setReserve({ fivePct: '70' }).join(' '), /whole number from 50 to 98/)
  assert.equal(existsSync(join(s.dataDir, 'profile.json')), false)
  assert.deepEqual(core.profile().planReserve, { fivePct: 80 })

  core.profile().name = ''
  assert.match(await d.reserve({ fivePct: 70 }), /^Not changed: /)
  assert.equal(existsSync(join(s.dataDir, 'profile.json')), false)
  assert.deepEqual(core.profile().planReserve, { fivePct: 80 })
  assert.equal(core.plan().five.line, 80)
})

test('plan_reserve during a hold says the change does not by itself lift it', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 88, 1)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  await s.advance(65_000)
  assert.equal(core.plan().by, 'reserve')
  assert.match(await d.reserve({ fivePct: 98 }), /A plan hold is standing; changing the line does not by itself lift it\. Jarvis lifts it only on a fresh reading taken after the 5-hour reset.*or the user says resume/)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  core.pausePlan('user')
  assert.match(await d.reserve(), /changing the line does not by itself lift it\. It stays until the user says resume\./)
})

test('a line raised over a reading already taken after the reset: the reply says the next check lifts the hold', { timeout: 300_000 }, async (t) => {
  const s = await setup(t)
  const file = join(s.dataDir, 'plan-limits.json')
  const hour = 3_600_000
  let windowEnds = Date.now() + hour
  const put = (usedPct: number): void => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct, resetsAt: windowEnds }, sevenDay: { usedPct: 30, resetsAt: Date.now() + 100 * hour }, at: Date.now() }))
    loadPlanLimits(file)
  }
  t.after(() => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 1, resetsAt: Date.now() + 3 * hour }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  })
  put(88)
  writeFileSync(join(s.dataDir, 'queue.json'), JSON.stringify({ next: 2, items: [{ id: 's1', project: 'One', goal: 'A goal.', model: 'sonnet', effort: '', estimate, startAt: Date.now() + 100 * hour, tries: 0 }] }))
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  await s.advance(hour)
  windowEnds = Date.now() + 5 * hour
  put(85)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  const due = /The latest reading, taken after the reset, is under where winding down starts, so Jarvis lifts the hold at the next check\./
  assert.match(await d.reserve({ fivePct: 98 }), due)
  const readAgain = await d.reserve()
  assert.match(readAgain, due)
  assert.doesNotMatch(readAgain, /new lines/)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
})

test('plan_reserve says when a saved change starts a plan hold or takes it hard', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 75, 1)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  assert.doesNotMatch(await d.reserve({ fivePct: 98 }), /next check/)
  // A line of 70% with winding down at the line: the reading of 75% is past both.
  assert.match(await d.reserve({ fivePct: 70 }), /the next check starts a plan hold and goes straight to hard: Jarvis interrupts running leads where it safely can\./)
  // Winding down at 70%, hard at 80%.
  const soft = await d.reserve({ fivePct: 80, fiveWindPct: 70 })
  assert.match(soft, /the next check starts a plan hold\./)
  assert.doesNotMatch(soft, /hard|interrupt/)
  assert.doesNotMatch(await d.reserve(), /next check/)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(core.plan().hard, false)
  assert.match(await d.reserve({ fivePct: 70 }), /A plan hold is standing.*The next check takes the hold hard: Jarvis interrupts running leads where it safely can\./)
  await s.advance(65_000)
  assert.equal(core.plan().hard, true)
  assert.doesNotMatch(await d.reserve({ fivePct: 69 }), /takes the hold hard/)
})

test('plan_reserve with no lead running and nothing queued says no hold starts', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 75, 0)
  const core = await s.boot()
  const d = await director(s.dataDir)
  t.after(async () => {
    await d.client.close()
    await s.cleanup(core)
  })
  const said = await d.reserve({ fivePct: 70 })
  assert.match(said, /already past where winding down starts, but with no lead running and nothing queued, no hold starts until there is one\./)
  assert.doesNotMatch(said, /next check/)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
})

test('no lead running, a start queued and the reading over the line: the hold comes on and the start does not fire',{ timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 97, 1)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  assert.equal(core.plan().held, false)
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  assert.equal(s.sessions.has('lead-one'), false, 'a queued start fired over the line')
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])
  await s.advance(130_000)
  assert.equal(s.sessions.has('lead-one'), false)
})

test('resume with no lead running and the reading still over the line: it says so, the start waits and the hold returns', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 97, 1)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  await s.advance(65_000)
  assert.equal(core.plan().held, true)
  const resumed = core.resumePlan()
  assert.match(resumed, /at or past the stop line of 90%/)
  await s.advance(2000)
  assert.equal(s.sessions.has('lead-one'), false, 'a queued start fired on resume')
  await s.advance(65_000)
  assert.equal(core.plan().held, true, 'the hold did not come back')
  assert.equal(s.sessions.has('lead-one'), false, 'a queued start fired on the next tick')
  assert.deepEqual(s.queued().map((q) => q.id), ['s1'])
})

test('no lead running, nothing queued and the reading over the line: no hold', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 97, 0)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  await s.advance(130_000)
  assert.equal(core.plan().held, false)
})

test('a retask whose compaction ends during a hold is not typed until the user resumes', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await s.cleanup(core)
  })
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const answer = (await client.callTool({ name: 'retask', arguments: { id: first.id, goal: 'Second goal here.', estimate_minutes: 10, estimate_tokens: 1000, why: 'test' } })) as { content: { text: string }[] }
  assert.match(answer.content[0].text, /compacting/)
  const typed = (): number => s.sent.filter((x) => x.id === first.id && /New goal from Jarvis/.test(x.text)).length
  core.pausePlan('user')
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'compact' })
  await s.advance(10_000)
  assert.equal(typed(), 0, 'the new goal was typed during the hold')
  await s.advance(120_000)
  assert.equal(typed(), 0, 'the new goal was typed during the hold')
  assert.match(core.resumePlan(), new RegExp(`New goals typed now: ${first.id}`))
  await s.advance(2000)
  assert.equal(typed(), 1)
})

test('a retask asked during a hold is typed when the user resumes', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await s.cleanup(core)
  })
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  core.pausePlan('user')
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const answer = (await client.callTool({ name: 'retask', arguments: { id: first.id, goal: 'Held goal here.', estimate_minutes: 10, estimate_tokens: 1000, why: 'test' } })) as { content: { text: string }[] }
  assert.match(answer.content[0].text, /queued and will be typed when Tester resumes/)
  const typed = (): number => s.sent.filter((x) => x.id === first.id && /New goal from Jarvis/.test(x.text)).length
  await s.advance(130_000)
  assert.equal(typed(), 0, 'the new goal was typed during the hold')
  assert.match(core.resumePlan(), new RegExp(`New goals typed now: ${first.id}`))
  // It compacts first, then the goal follows.
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'compact' })
  await s.advance(10_000)
  assert.equal(typed(), 1)
})

test('minutes a lead spends held are not charged against its time budget after a resume', { timeout: 180_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  const budgetTold = (): number => s.sent.filter((x) => x.id === first.id && /\[Jarvis budget\]/.test(x.text)).length
  core.pausePlan('user')
  await s.advance(15 * 60_000)
  assert.equal(budgetTold(), 0, 'charged for minutes held')
  core.resumePlan()
  // 25 minutes in all, 10 charged of a 20-minute budget.
  await s.advance(10 * 60_000)
  assert.equal(budgetTold(), 0, 'held minutes were charged after the resume')
  // 15 more charged minutes put it over.
  await s.advance(15 * 60_000)
  assert.ok(budgetTold() >= 1, 'the budget never counted the minutes after the resume')
})

/** A core with one lead at work on its first task, and a Director MCP client. */
async function working(t: TestContext, remoteResume = false) {
  const s = await setup(t)
  s.opts.remoteResume = remoteResume
  const core = await s.boot()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await s.cleanup(core)
  })
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  const retask = (goal: string): Promise<string> => tool('retask', { id: first.id, goal, estimate_minutes: 10, estimate_tokens: 1000, why: 'test' })
  const toLead = (pattern: RegExp): string[] => s.sent.filter((x) => x.id === first.id && pattern.test(x.text)).map((x) => x.text)
  const compacted = async (): Promise<void> => {
    await s.advance(2000)
    applyHook(first.id, { hook_event_name: 'SessionStart', source: 'compact' })
    await s.advance(10_000)
  }
  return { s, core, id: first.id, tool, retask, toLead, compacted }
}

const taskEnds = (dataDir: string): { outcome: string; used: { minutes: number } }[] =>
  readFileSync(join(dataDir, 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; outcome: string; used: { minutes: number } }).filter((x) => x.kind === 'task-end')

test('a second retask within one hold: only the latest goal is typed, once', { timeout: 120_000 }, async (t) => {
  const w = await working(t)
  w.core.pausePlan('user')
  await w.retask('Earlier held goal.')
  await w.retask('Later held goal.')
  assert.match(w.core.resumePlan(), new RegExp(`New goals typed now: ${w.id}`))
  await w.compacted()
  // The lead takes it, so the goal watch does not type it again.
  applyHook(w.id, { hook_event_name: 'UserPromptSubmit', prompt: w.toLead(/New goal from Jarvis/)[0] })
  await w.s.advance(120_000)
  const typed = w.toLead(/New goal from Jarvis/)
  assert.equal(typed.length, 1)
  assert.match(typed[0], /Later held goal\./)
  assert.equal(w.toLead(/Earlier held goal\./).length, 0)
})

for (const how of ['is stopped', 'exits'] as const) {
  test(`a lead retasked during a hold that ${how} before the resume is not listed as typed`, { timeout: 120_000 }, async (t) => {
    const w = await working(t)
    w.core.pausePlan('user')
    await w.retask('Held goal here.')
    if (how === 'exits') w.s.exit(w.id)
    else assert.equal(await w.core.stopLeadAsUser(w.id), true)
    const resumed = w.core.resumePlan()
    assert.doesNotMatch(resumed, /New goals/)
    await w.s.advance(10_000)
    assert.equal(w.toLead(/New goal from Jarvis|\/compact/).length, 0)
  })
}

test('two holds in a row on one task: both are left out of the recorded minutes', { timeout: 300_000 }, async (t) => {
  const w = await working(t)
  w.core.pausePlan('user')
  await w.s.advance(10 * 60_000)
  w.core.resumePlan()
  await w.s.advance(3 * 60_000)
  w.core.pausePlan('user')
  await w.s.advance(7 * 60_000)
  w.core.resumePlan()
  await w.s.advance(2 * 60_000)
  await w.core.stopLeadAsUser(w.id)
  assert.deepEqual(taskEnds(w.s.dataDir).map((x) => [x.outcome, x.used.minutes]), [['stopped', 5]])
})

const endings = {
  stopped: async (w: Awaited<ReturnType<typeof working>>) => void (await w.core.stopLeadAsUser(w.id)),
  exited: async (w: Awaited<ReturnType<typeof working>>) => w.s.exit(w.id),
  redirected: async (w: Awaited<ReturnType<typeof working>>) => void (await w.retask('Next goal.')),
  done: async (w: Awaited<ReturnType<typeof working>>) => void (await w.tool('close_task', { id: w.id, outcome: 'done', why: 'test' })),
  interrupted: async (w: Awaited<ReturnType<typeof working>>) => w.core.shutdown()
}
for (const [outcome, end] of Object.entries(endings)) {
  test(`a task ${outcome} during a hold records no held minutes, from an earlier hold or the standing one`, { timeout: 300_000 }, async (t) => {
    const w = await working(t)
    await w.s.advance(4 * 60_000)
    w.core.pausePlan('user')
    await w.s.advance(10 * 60_000)
    w.core.resumePlan()
    await w.s.advance(2 * 60_000)
    w.core.pausePlan('user')
    await w.s.advance(20 * 60_000)
    assert.equal(w.core.leadDetail(w.id)?.used.minutes, 6)
    await end(w)
    assert.deepEqual(taskEnds(w.s.dataDir).map((x) => [x.outcome, x.used.minutes]), [[outcome, 6]])
  })
}

const onlyUser = /only Tester does, by pressing Resume or saying "resume"\. Answering an inbox question does not lift it/

test('a start refused and a retask queued during a hold say only the user lifts it, and not by an inbox answer', { timeout: 120_000 }, async (t) => {
  const w = await working(t)
  w.core.pausePlan('user')
  const refused = await w.core.startLead('Two', 'Another goal.', 'sonnet', estimate)
  assert.ok('error' in refused)
  assert.match(refused.error, /You cannot lift it/)
  assert.match(refused.error, onlyUser)
  const reply = await w.retask('Held goal here.')
  assert.match(reply, /You cannot lift it/)
  assert.match(reply, onlyUser)
  assert.match(await w.tool('list_sessions'), /new goal not sent yet \(waiting for the plan hold to be lifted\)/)
})

test('a start refused during a hold Jarvis can lift itself says so', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  seed(t, s.dataDir, 97, 1)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  await s.advance(65_000)
  assert.equal(core.plan().by, 'reserve')
  const refused = await core.startLead('Two', 'Another goal.', 'sonnet', estimate)
  assert.ok('error' in refused)
  assert.match(refused.error, /apart from Jarvis's own lift after the 5-hour reset, only Tester does/)
})

test('a pause tells the Director that a retask is queued, not forbidden', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const core = await s.boot()
  t.after(() => s.cleanup(core))
  assert.equal(core.startDirector(), null)
  core.pausePlan('user')
  await s.advance(10_000)
  const toDirector = s.sent.filter((x) => x.id === 'director').map((x) => x.text).join('\n')
  assert.match(toDirector, /Do not start anything until Tester resumes; a retask is accepted and queued until then\./)
})

test('goals kept held by a resume over the stop line are typed once a later check finds no hold', { timeout: 180_000 }, async (t) => {
  const s = await setup(t)
  const file = join(s.dataDir, 'plan-limits.json')
  const put = (usedPct: number): void => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct, resetsAt: Date.now() + 3 * 3_600_000 }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  }
  t.after(() => {
    writeFileSync(file, JSON.stringify({ fiveHour: { usedPct: 1, resetsAt: Date.now() + 3 * 3_600_000 }, sevenDay: null, at: Date.now() }))
    loadPlanLimits(file)
  })
  put(10)
  const core = await s.boot()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await s.cleanup(core)
  })
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  core.pausePlan('user')
  put(97)
  await client.callTool({ name: 'retask', arguments: { id: first.id, goal: 'Held goal here.', estimate_minutes: 10, estimate_tokens: 1000, why: 'test' } })
  assert.match(core.resumePlan(), new RegExp(`New goals still held: ${first.id}`))
  put(5)
  await s.advance(65_000)
  assert.equal(core.plan().held, false)
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'compact' })
  await s.advance(10_000)
  assert.equal(s.sent.filter((x) => x.id === first.id && /New goal from Jarvis/.test(x.text)).length, 1)
})

test('a goal held by both the plan hold and the login stays held when the plan hold lifts, and is typed once when the login is back', { timeout: 180_000 }, async (t) => {
  const s = await setup(t)
  const fake = { status: { loggedIn: true, expiresAt: null } as LoginStatus }
  s.opts.login = { probe: () => Promise.resolve(fake.status), failedAt: () => null }
  const core = await s.boot()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await s.cleanup(core)
  })
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  // The login goes out, and the plan is paused.
  fake.status = { loggedIn: false, expiresAt: null }
  assert.equal((await core.loginCheck()).loggedIn, false)
  core.pausePlan('user')
  await client.callTool({ name: 'retask', arguments: { id: first.id, goal: 'Doubly held goal.', estimate_minutes: 10, estimate_tokens: 1000, why: 'test' } })
  const typed = (): number => s.sent.filter((x) => x.id === first.id && /New goal from Jarvis/.test(x.text)).length
  const anything = (): number => s.sent.filter((x) => x.id === first.id && /New goal from Jarvis|\/compact/.test(x.text)).length
  const didNotComeBack = (): number => s.replies().filter((r) => /The plan hold did not come back/.test(r)).length
  assert.equal(anything(), 0)

  // The plan hold lifts while the login is still out: the goal stays held, and the plan check says nothing.
  core.resumePlan()
  assert.equal(core.plan().held, false)
  await s.advance(130_000)
  assert.equal(anything(), 0, 'the goal was typed while the login was out')
  assert.equal(didNotComeBack(), 0)
  assert.equal(core.login().loggedIn, false)

  // The login comes back: the goal is typed, once (it compacts first).
  fake.status = { loggedIn: true, expiresAt: null }
  assert.equal((await core.loginCheck()).loggedIn, true)
  await s.advance(2000)
  applyHook(first.id, { hook_event_name: 'SessionStart', source: 'compact' })
  await s.advance(10_000)
  assert.equal(typed(), 1)
  // The lead takes it, so the goal watch does not type it again.
  applyHook(first.id, { hook_event_name: 'UserPromptSubmit', prompt: s.sent.filter((x) => x.id === first.id && /New goal from Jarvis/.test(x.text))[0].text })
  await s.advance(130_000)
  assert.equal(typed(), 1)
  assert.equal(didNotComeBack(), 0)
})

/** A Claude Code transcript line for a prompt: by default the user's "resume" from a remote client, a second from now. */
const promptLine = (over: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ type: 'user', origin: { kind: 'human' }, promptSource: 'sdk', clientPlatform: 'desktop_app', timestamp: new Date(Date.now() + 1000).toISOString(), message: { role: 'user', content: 'resume' }, ...over })}\n`

/** A paused core with a lead and the Director, and a way to end a turn on a transcript holding the given lines. */
async function paused(t: TestContext, remoteResume = true) {
  const w = await working(t, remoteResume)
  assert.equal(w.core.startDirector(), null)
  w.core.pausePlan('user')
  const turnEnd = (id: string, lines: string): string => {
    const file = join(w.s.dataDir, `${id}.jsonl`)
    writeFileSync(file, lines)
    applyHook(id, { hook_event_name: 'Stop', transcript_path: file })
    return file
  }
  return { ...w, turnEnd }
}

test('a "resume" from a remote client in the Director transcript lifts the hold when its turn ends', { timeout: 120_000 }, async (t) => {
  const p = await paused(t)
  p.turnEnd('director', promptLine())
  assert.equal(p.core.plan().held, false)
})

test('a "resume" written after the turn-end report is found at the next plan check', { timeout: 120_000 }, async (t) => {
  const p = await paused(t)
  const file = p.turnEnd('director', '')
  assert.equal(p.core.plan().held, true)
  writeFileSync(file, promptLine())
  await p.s.advance(65_000)
  assert.equal(p.core.plan().held, false)
})

test('with Remote Control resume off (the default), a remote "resume" does not lift the hold', { timeout: 120_000 }, async (t) => {
  const p = await paused(t, false)
  p.turnEnd('director', promptLine())
  await p.s.advance(65_000)
  assert.equal(p.core.plan().held, true)
})

test('the same "resume" in a lead transcript does not lift the hold',{ timeout: 120_000 }, async (t) => {
  const p = await paused(t)
  p.turnEnd(p.id, promptLine())
  await p.s.advance(65_000)
  assert.equal(p.core.plan().held, true)
})

test('a typed, peer-sent or earlier "resume" in the Director transcript does not lift the hold', { timeout: 120_000 }, async (t) => {
  const p = await paused(t)
  p.turnEnd('director', promptLine({ clientPlatform: undefined }) + promptLine({ origin: { kind: 'peer' } }) + promptLine({ timestamp: new Date(Date.now() - 1000).toISOString() }))
  await p.s.advance(65_000)
  assert.equal(p.core.plan().held, true)
})
