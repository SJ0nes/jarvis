// The wiring of the resource hold in core.ts: the real core with a stand-in session host (no claude, no PTY) and a
// stand-in reader, so nothing depends on this PC's load. Everything it reads or writes is in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

test('a resource hold refuses and queues starts, holds the queue, flags heavy runs, and lifts', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-hold-'))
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
  const holdFile = join(dataDir, 'heavy-hold')
  // Left over from a run that died while holding.
  writeFileSync(holdFile, 'old')
  // Queued earlier for much later, under the project name as it was typed.
  const earlier = { id: 's1', project: 'two', goal: 'another goal.', model: 'haiku', effort: 'low', estimate: { minutes: 5, tokens: 500 }, startAt: Date.now() + 10 * 24 * 3_600_000, tries: 0 }
  writeFileSync(join(dataDir, 'queue.json'), JSON.stringify({ next: 2, items: [earlier] }))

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

  const sessions = new Map<string, { spec: SessionSpec; settings: string }>()
  const sent: string[] = []
  const create: typeof createHost = () => ({
    start: (spec, args) => void sessions.set(spec.id, { spec, settings: args![args!.indexOf('--settings') + 1] }),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push(text)
      return sessions.has(id)
    },
    stop: async (id) => void sessions.delete(id),
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()].map((s) => s.spec),
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24], remoteName: '', directorModel: 'fable' }
  let freeGb = 20
  let broken = false
  const events: CoreEvent[] = []
  const core = await createCore(
    {
      repoDir, dataDir, profile, remote: false, createHost: create,
      readResources: () => {
        if (broken) throw new Error('boom')
        return { freeGb, cpuPercent: 10, note: '' }
      }
    },
    (e) => void events.push(e)
  )
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(existsSync(holdFile), false, 'removed at start')

  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(sessions.get(id)!.settings, 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, ...extra }) })
    assert.equal(r.status, 204)
  }
  assert.equal(core.startDirector(), null)
  const director = [...sessions.keys()][0]
  await hook(director, 'SessionStart', { source: 'startup' })
  await hook(director, 'UserPromptSubmit', { prompt: 'OK?' })
  await advance(2000)
  await hook(director, 'Stop')

  const estimate = { minutes: 10, tokens: 1000 }
  const first = await core.startLead('One', 'A goal.', 'sonnet', estimate)
  assert.ok(!('error' in first), JSON.stringify(first))
  const env = (JSON.parse(readFileSync(sessions.get(first.id)!.settings, 'utf8')) as { env: Record<string, string> }).env
  assert.equal(env.JARVIS_HEAVY_HOLD, holdFile)
  assert.deepEqual(core.resources(), { held: false, reason: '', freeGb: 20, cpuPercent: 10, note: '' })

  const holds = (): boolean[] => events.flatMap((e) => (e.kind === 'resource-hold' ? [e.resources.held] : []))
  const told = (): number => sent.join('\n').split('Resource hold:').length - 1
  const queued = (): { id: string; project: string; goal: string; model: string; effort: string; estimate: { minutes: number }; overrideFit?: boolean; tellWhenDone?: boolean }[] => (existsSync(join(dataDir, 'queue.json')) ? (JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')) as { items: ReturnType<typeof queued> }).items : [])

  freeGb = 2.5
  await advance(10_000)
  assert.deepEqual(holds(), [true])
  assert.equal(core.resources().held, true)
  assert.ok(existsSync(holdFile))

  const refused = await core.startLead('Two', 'Another goal.', 'sonnet', estimate, undefined, false, false, true)
  assert.ok('error' in refused)
  assert.match(refused.error, /2\.5 GB free/)
  assert.match(refused.error, /queued it as s1/)
  // Merged into the item already queued: the newer goal and options, due now.
  assert.deepEqual(queued().map((q) => [q.id, q.project, q.goal, q.model, q.effort, q.estimate.minutes, q.tellWhenDone]), [['s1', 'Two', 'Another goal.', 'sonnet', 'low', 10, true]])
  const again = await core.startLead('two', '  ANOTHER goal. ', '', { minutes: 20, tokens: 2000 }, 'high', true)
  assert.ok('error' in again)
  // What the newer call leaves out is kept.
  assert.deepEqual(queued().map((q) => [q.id, q.goal, q.model, q.effort, q.estimate.minutes, q.overrideFit, q.tellWhenDone]), [['s1', '  ANOTHER goal. ', 'sonnet', 'high', 20, true, true]])
  assert.ok('error' in (await core.startLead('Three', 'A third goal.', 'sonnet', estimate)))
  assert.equal(queued().length, 2)

  // A running lead is still messaged.
  assert.ok(await core.messageLeadAsUser(first.id, 'Carry on.'))

  // The queue is left alone and the file stays fresh for as long as the hold lasts.
  rmSync(holdFile)
  await advance(150_000)
  assert.ok(existsSync(holdFile), 'not refreshed')
  assert.equal(sessions.has('lead-two'), false)
  assert.equal(queued().length, 2)
  assert.equal(told(), 1, sent.join('\n'))
  assert.match(sent.join('\n'), /Resource hold: .*2\.5 GB free/)

  // One queued lead at a time, in order, with time for the readings to react in between.
  freeGb = 20
  for (let i = 0; i < 300 && !sessions.has('lead-two'); i++) await advance(500)
  assert.ok(sessions.has('lead-two'), 'the queued lead did not start')
  assert.deepEqual(holds(), [true, false])
  assert.equal(existsSync(holdFile), false)
  await advance(29_000)
  assert.equal(sessions.has('lead-three'), false, 'two queued leads started together')
  assert.deepEqual(queued().map((q) => q.project), ['Three'])
  await advance(90_000)
  assert.ok(sessions.has('lead-three'))
  assert.equal(queued().length, 0)

  // Turned off in the profile: a hold ends at once and none begins.
  freeGb = 1
  await advance(10_000)
  assert.equal(core.resources().held, true)
  for (const id of ['lead-two', 'lead-three']) sessions.delete(id)
  assert.ok('error' in (await core.startLead('Two', 'Once more.', 'sonnet', estimate)))
  assert.ok('error' in (await core.startLead('Three', 'Once more.', 'sonnet', estimate)))
  profile.resourceHold = false
  await advance(5000)
  assert.equal(core.resources().held, false)
  assert.equal(core.resources().freeGb, null)
  assert.equal(existsSync(holdFile), false)
  // With the watch off, every due start goes in the same pass.
  for (let i = 0; i < 300 && !sessions.has('lead-two'); i++) await advance(500)
  assert.ok(sessions.has('lead-two') && sessions.has('lead-three'), 'the queued starts were spread out')
  assert.equal(queued().length, 0)
  delete profile.resourceHold

  // A reader that throws holds nothing and stops nothing.
  broken = true
  await advance(10_000)
  assert.equal(core.resources().held, false)
  assert.equal(core.resources().freeGb, null)
  assert.match(core.resources().note, /could not be read/)
})
