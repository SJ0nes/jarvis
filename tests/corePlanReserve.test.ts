// The plan reserve in core.ts: the real core with a stand-in session host that records what is typed and written, and
// readings injected through the saved plan-limits file. Nothing here starts claude, a PTY or touches the user's profile.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'
import { hardStep, typeable } from '../src/main/planGuard.ts'
import { applyHook, loadPlanLimits } from '../src/main/status.ts'

const estimate = { minutes: 10, tokens: 1000 }
const ESC = '\x1b'

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-planreserve-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const names = ['One', 'Two', 'Three']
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
  const written: { id: string; data: string }[] = []
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id, data) => {
      written.push({ id, data })
      return sessions.has(id)
    },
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
  })
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 0], remoteName: '', directorModel: 'fable' }
  const events: CoreEvent[] = []
  const limitsFile = join(dataDir, 'plan-limits.json')
  /** Puts a plan reading in place, `ageMs` old, with the 5-hour window resetting in three hours. */
  const reading = (usedPct: number, ageMs = 0): void => {
    writeFileSync(limitsFile, JSON.stringify({ fiveHour: { usedPct, resetsAt: Date.now() + 3 * 3_600_000 }, sevenDay: null, at: Date.now() - ageMs }))
    loadPlanLimits(limitsFile)
  }
  reading(10)
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: create, readResources: () => ({ freeGb: 20, cpuPercent: 10, note: '' }) }, (e) => void events.push(e))
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    // The hard line's git read can still hold a folder for a moment on Windows.
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
  })
  const replies = (): string[] => events.flatMap((e) => (e.kind === 'reply' ? [e.text] : []))
  /** A lead started, its first prompt in, and its turn running with no tool open. */
  const lead = async (project: string): Promise<string> => {
    const r = await core.startLead(project, 'A goal.', 'sonnet', estimate)
    assert.ok(!('error' in r), JSON.stringify(r))
    applyHook(r.id, { hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    applyHook(r.id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
    applyHook(r.id, { hook_event_name: 'PreToolUse' })
    applyHook(r.id, { hook_event_name: 'PostToolUse' })
    return r.id
  }
  const windDowns = (id: string): number => sent.filter((s) => s.id === id && /\[From Jarvis, plan reserve\]/.test(s.text)).length
  const escapes = (id: string): number => written.filter((w) => w.id === id && w.data === ESC).length
  /** Waits for a notice that needs a real process (the git read) to be said. */
  const until = async (pattern: RegExp): Promise<string> => {
    for (let i = 0; i < 100; i++) {
      const hit = replies().find((x) => pattern.test(x))
      if (hit) return hit
      await advance(500)
      await sleep(20)
    }
    assert.fail(`never said: ${pattern}\n${replies().join('\n')}`)
  }
  return { core, sessions, sent, advance, reading, replies, lead, windDowns, escapes, until, dataDir }
}

test('a lead with an open question or approval is not typeable, so neither wind-down nor Escape touches it', () => {
  const base = { status: 'idle', firstPromptPending: false, guardPending: false, compacting: false, exited: false }
  assert.deepEqual(typeable(base), { ok: true })
  const t = typeable({ ...base, openQuestion: true })
  assert.equal(t.ok, false)
  assert.match(t.ok ? '' : t.why, /question or approval/)
  // hardStep leaves a lead that is not typeable, with the reason, whatever its place in the turn.
  const h = hardStep({ atPrompt: false, toolOpen: false, typeable: false, why: t.ok ? undefined : t.why, interrupted: false })
  assert.equal(h.do, 'leave')
  assert.match(h.why, /question or approval/)
})

test('a stale reading over the line makes no hold', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  await s.lead('One')
  s.reading(95, 2 * 3_600_000)
  await s.advance(130_000)
  assert.equal(s.core.plan().held, false)
  assert.equal(existsSync(join(s.dataDir, 'plan-hold.json')), false)
  assert.equal(s.windDowns('lead-one'), 0)
})

test('the soft line holds, tells a typeable lead once, and reports the one it cannot type to', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const one = await s.lead('One')
  const two = await s.lead('Two')
  applyHook(two, { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Allow this?' })
  s.reading(85)
  await s.advance(130_000)
  assert.equal(s.core.plan().held, true)
  assert.equal(s.core.plan().by, 'reserve')
  assert.equal(s.core.plan().hard, false)
  assert.equal(s.windDowns(one), 1)
  assert.equal(s.windDowns(two), 0)
  assert.ok(s.replies().some((r) => /Two lead: not told, it is showing a question or dialog/.test(r)), s.replies().join('\n'))
  // Later ticks do not tell it again, nor repeat the report.
  await s.advance(300_000)
  assert.equal(s.windDowns(one), 1)
  assert.equal(s.replies().filter((r) => /Two lead: not told/.test(r)).length, 1)
  assert.equal(s.escapes(one), 0)
  // The question is answered: the next tick can tell it.
  applyHook(two, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  await s.advance(130_000)
  assert.equal(s.windDowns(two), 1)
})

test('the hard line interrupts a lead between tools, waits on an open tool, and never interrupts twice', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  const one = await s.lead('One')
  const two = await s.lead('Two')
  applyHook(two, { hook_event_name: 'PreToolUse' })
  s.reading(85)
  await s.advance(130_000)
  assert.equal(s.core.plan().held, true)
  assert.equal(s.escapes(one) + s.escapes(two), 0, 'interrupted at the soft line')
  s.reading(92)
  await s.advance(70_000)
  assert.equal(s.core.plan().hard, true)
  assert.equal(s.escapes(one), 1)
  assert.equal(s.escapes(two), 0, 'interrupted a lead with a tool open')
  const said = await s.until(/Plan hard line/)
  assert.match(said, /Interrupted: One/)
  assert.match(said, /Waiting on a running tool.*Two/)
  assert.match(said, /Jarvis has not killed any process, closed any session or touched git\./)
  // Still waiting, still once.
  await s.advance(200_000)
  assert.equal(s.escapes(one), 1)
  assert.equal(s.escapes(two), 0)
  // The tool ends: the next tick interrupts it, and only once.
  applyHook(two, { hook_event_name: 'PostToolUse' })
  await s.advance(70_000)
  assert.equal(s.escapes(two), 1)
  await s.advance(300_000)
  assert.equal(s.escapes(one), 1)
  assert.equal(s.escapes(two), 1)
  // The second notice waits on a real git read; the test must not end before it is written.
  await s.until(/Interrupted: Two/)
})

test('a lead with no tool reading is left alone at the hard line', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  // No hook has been seen for it: whether a tool is open is unknown, and it is not at a known place in a turn.
  const r = await s.core.startLead('Three', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in r), JSON.stringify(r))
  applyHook(r.id, { hook_event_name: 'SessionStart', source: 'startup' })
  await s.advance(2000)
  s.reading(95)
  await s.advance(130_000)
  assert.equal(s.core.plan().hard, true)
  assert.equal(s.escapes(r.id), 0)
  await s.until(/Plan hard line/)
  assert.equal(s.escapes(r.id), 0)
})

test('the reset line tells the user, wakes nothing and starts nothing queued', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  await s.lead('One')
  s.reading(85)
  await s.advance(130_000)
  assert.equal(s.core.plan().held, true)
  const refused = await s.core.startLead('Two', 'Another goal.', 'sonnet', estimate)
  assert.ok('error' in refused)
  assert.ok(refused.queued)
  s.reading(40)
  await s.advance(130_000)
  const said = await s.until(/limit has reset/)
  assert.match(said, /Nothing has restarted/)
  assert.ok(said.includes(refused.queued), said)
  await s.advance(300_000)
  assert.equal(s.sessions.has('lead-two'), false, 'a queued start fired after the reset')
  assert.equal(s.core.plan().held, true)
  assert.equal(s.replies().filter((r) => /limit has reset/.test(r)).length, 1)
})

test('a wound lead ending its turn during a hold does not wake the Director', { timeout: 120_000 }, async (t) => {
  const s = await setup(t)
  assert.equal(s.core.startDirector(), null)
  const one = await s.lead('One')
  const finished = new RegExp(`lead \\(${one}\\) finished a turn`)
  const toDirector = (): string => s.sent.filter((x) => x.id === 'director').map((x) => x.text).join('\n')
  const turn = async (): Promise<void> => {
    applyHook(one, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
    await s.advance(500)
    applyHook(one, { hook_event_name: 'Stop' })
    await s.advance(8000)
  }
  // Without a hold the turn end does reach the Director, so the harness can see a wake.
  await turn()
  assert.match(toDirector(), finished, 'the control turn did not wake the Director')
  s.reading(85)
  await s.advance(130_000)
  assert.equal(s.windDowns(one), 1)
  const before = toDirector()
  await turn()
  await turn()
  assert.equal(toDirector().slice(before.length), '', 'the Director was woken during the hold')
})
