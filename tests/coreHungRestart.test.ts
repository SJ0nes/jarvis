// An unattended run's hung-goal watch, power-save hold and sleep warning in the real core, with a stand-in session
// host (no claude, no PTY) and no notify, so nothing is sent anywhere. Everything is in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

test('a run restarts a hung lead once, keeps the PC awake and warns about sleep', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-hungrun-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const names = ['Demo', 'Deaf', 'Other', 'Late']
  const dirs = names.map((n) => join(root, n.toLowerCase()))
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...dirs]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  const trusted = [...dirs, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  names.forEach((n, i) => writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${dirs[i]}'\n---\n\n# ${n}\n`))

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
  const escapes: string[] = []
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id, data) => {
      if (data === '\x1b') escapes.push(id)
      return sessions.has(id)
    },
    send: async (id, text) => (sent.push({ id, text }), sessions.has(id)),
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

  const awake: boolean[] = []
  let sleepReads = 0
  let sleepFails = false
  const events: CoreEvent[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 0] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore(
    {
      repoDir, dataDir, profile, remote: false, createHost: create,
      // Throws every time: the tick must carry on regardless, or nothing below would happen.
      keepAwake: (on) => {
        awake.push(on)
        throw new Error('no blocker')
      },
      sleepSetting: async () => {
        sleepReads++
        if (sleepFails) throw new Error('no powercfg')
        return { ac: 1800, dc: 0 }
      }
    },
    (e) => void events.push(e)
  )
  const client = new Client({ name: 'test', version: '1' })
  let down = false
  t.after(async () => {
    await client.close()
    if (!down) await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text

  const transcriptOf = (id: string): string => join(root, `${id}.jsonl`)
  const touch = (id: string): void => utimesSync(transcriptOf(id), Date.now() / 1000, Date.now() / 1000)
  const write = (id: string, record: object): void => {
    appendFileSync(transcriptOf(id), JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
    touch(id)
  }
  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, transcript_path: transcriptOf(id), ...extra }) })
  }
  const typed = (id: string): string[] => sent.filter((s) => s.id === id).map((s) => s.text)
  const carryOns = (id: string): string[] => typed(id).filter((s) => s.startsWith('Nothing was written for'))
  const director = (): string => typed('director').join('\n')
  const count = (text: string, part: RegExp): number => text.match(part)?.length ?? 0
  const startLead = async (project: string): Promise<string> => {
    const id = `lead-${project.toLowerCase()}`
    writeFileSync(transcriptOf(id), '')
    assert.match(await tool('start_lead', { project, goal: `The ${project} goal.`, estimate_minutes: 600, estimate_tokens: 5_000_000 }), /^Started lead/)
    await hook(id, 'SessionStart', { source: 'startup' })
    await advance(2000)
    write(id, { type: 'user', message: { content: typed(id).at(-1)! } })
    await advance(6000)
    return id
  }
  let seq = 0
  const working = async (id: string, prompt = 'go'): Promise<void> => {
    await hook(id, 'UserPromptSubmit', { prompt })
    await advance(500)
    write(id, { type: 'user', message: { content: prompt } })
    write(id, { type: 'assistant', message: { id: `m${++seq}`, stop_reason: 'tool_use', content: [{ type: 'text', text: 'Working.' }] } })
  }
  const stop = async (id: string): Promise<void> => {
    await hook(id, 'Stop')
    await advance(8000)
  }
  const jump = async (minutes: number, then = 130_000): Promise<void> => {
    t.mock.timers.setTime(Date.now() + minutes * 60_000)
    await advance(then)
  }
  /** Moves on a second at a time until `done`, for at most `ms`. */
  const until = async (ms: number, done: () => boolean): Promise<boolean> => {
    for (let i = 0; i < ms && !done(); i += 1000) await advance(1000)
    return done()
  }
  const interrupt = (id: string): void => write(id, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  const spoken = (): string[] => events.flatMap((e) => (e.kind === 'reply' && /sleeps/.test(e.text) ? [e.text] : []))

  assert.equal(core.startDirector(), null)
  await hook('director', 'SessionStart', { source: 'startup' })
  await advance(2000)

  const demo = await startLead('Demo')
  const deaf = await startLead('Deaf')
  const other = await startLead('Other')

  // Outside a run nothing is pressed, and the PC is not held awake.
  await working(demo)
  await jump(12)
  assert.deepEqual(escapes, [], 'Escape outside a run')
  await stop(demo)
  assert.deepEqual(awake, [])

  assert.match(await tool('run_start'), /^Not started/)
  assert.equal(sleepReads, 0)
  assert.deepEqual(spoken(), [])
  const agreed = { id: 'a', title: 'Fix it', minutes: 30, tokens: 1000, after: [], approvedBy: 'user' }
  const plan = (project: string, priority: number): object => ({ project, goal: 'ship', limits: [], worthwhile: [], decisions: [], priority, tasks: [agreed] })
  await tool('run_save', { projects: [plan('Demo', 1), plan('Deaf', 2), plan('Late', 3)] })
  assert.match(await tool('run_start'), /open: Demo, Deaf.*sleeps after 30 min idle on mains/s)
  assert.deepEqual(spoken(), ['Run: The PC sleeps after 30 min idle on mains.'])
  assert.match(await tool('run_start'), /^Not started/)
  assert.equal(spoken().length, 1)
  await advance(5000)
  assert.deepEqual(awake, [true])

  // A lead whose project is not in the run is left alone.
  await working(other)
  await jump(12)
  assert.deepEqual(escapes, [], 'Escape for a lead not in the run')
  await stop(other)

  // Hung in the run: Escape after 11 minutes, and nothing typed until the interrupt is seen.
  await working(demo)
  await jump(9, 60_000)
  assert.deepEqual(escapes, [], 'Escape too early')
  assert.ok(await until(130_000, () => escapes.length > 0), 'no Escape')
  assert.deepEqual(escapes, [demo])
  await advance(40_000)
  assert.deepEqual(carryOns(demo), [], 'typed without a confirmed interrupt')
  interrupt(demo)
  await advance(10_000)
  assert.deepEqual(carryOns(demo), ['Nothing was written for 11 min, so Jarvis stopped that turn. Carry on from where you stopped; check what the last command did before running it again.'])
  assert.doesNotMatch(director(), /stopped with Esc|lead-demo\) may be hung/, 'the restart raised an event')

  // It hangs again on the same task: the Director is told once, and nothing more is pressed or typed.
  await working(demo, carryOns(demo)[0])
  await advance(10_000)
  const before = typed(demo).length
  await jump(12)
  await jump(30)
  assert.deepEqual(escapes, [demo], 'a second restart')
  assert.equal(typed(demo).length, before)
  assert.equal(count(director(), /\(lead-demo\) hung again/g), 1)
  assert.doesNotMatch(director(), /\(lead-demo\) may be hung/)
  // The give-up covers this quiet: the stall count still reaches three looks, and no alert of any kind follows.
  const stalls = (): number => events.filter((e) => e.kind === 'log' && e.text.startsWith(`${demo}: no progress for three looks`)).length
  for (let i = 0; i < 4 && stalls() === 0; i++) await jump(6)
  assert.equal(stalls(), 1, 'the stall count never raised')
  assert.doesNotMatch(director(), /\(lead-demo\)[^|\n]*(?:has made no progress|no movement|has written nothing|no activity for)/, 'the same quiet was told again')
  await stop(demo)

  // An Escape that is not taken: told after 60 s, and a late interrupt types nothing.
  await working(deaf)
  await jump(10, 0)
  assert.ok(await until(130_000, () => (escapes as string[]).includes(deaf)), 'no Escape')
  await advance(75_000)
  await jump(2, 10_000)
  assert.equal(count(director(), /\(lead-deaf\).*had not stopped the turn/g), 1)
  interrupt(deaf)
  await advance(20_000)
  assert.deepEqual(carryOns(deaf), [], 'typed after the Director was told')
  assert.match(director(), /\(lead-deaf\).*stopped with Esc/s)

  const logged = readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; lead?: string; step?: string })
  assert.deepEqual(logged.filter((e) => e.kind === 'hung-restart').map((e) => [e.lead, e.step]), [[demo, 'escape'], [demo, 'carry-on'], [demo, 'hung-again'], [deaf, 'escape'], [deaf, 'not-taken']])

  // A long call with no 10 min cap is not a hang: left alone, and the usual 15 min line goes to the Director.
  const late = await startLead('Late')
  await working(late)
  write(late, { type: 'assistant', message: { id: 'mcp', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q', name: 'mcp__db__query', input: {} }] } })
  await jump(12)
  assert.ok(!(escapes as string[]).includes(late), 'Escape during a long call')
  await jump(4)
  assert.match(director(), /\(lead-late\) may be hung/)
  await stop(late)

  // The run ends between the Escape and its confirmation: nothing is typed, and the Director hears the turn ended.
  await working(late)
  await jump(10, 0)
  assert.ok(await until(130_000, () => (escapes as string[]).includes(late)), 'no Escape')
  await tool('run_end', { why: 'done' })
  interrupt(late)
  await advance(20_000)
  assert.deepEqual(carryOns(late), [], 'carried on after the run ended')
  assert.match(director(), /\(lead-late\).*stopped with Esc/s)
  assert.deepEqual(awake, [true, false])

  // Sleep timers that cannot be read are said as n/a with the reason, and the run still opens.
  sleepFails = true
  assert.match(await tool('run_start'), /The run is open.*Sleep setting n\/a \(SLEEP-UNREADABLE\)/s)
  assert.ok(events.some((e) => e.kind === 'reply' && e.text.includes('SLEEP-UNREADABLE')), 'not said')
  await advance(6000)
  assert.deepEqual(awake, [true, false, true])

  // A run log that cannot be read releases the PC.
  const runLog = join(dataDir, 'run-log.json')
  const saved = readFileSync(runLog, 'utf8')
  writeFileSync(runLog, '{ torn')
  await advance(6000)
  assert.deepEqual(awake, [true, false, true, false])
  writeFileSync(runLog, saved)
  await advance(6000)
  down = true
  await core.shutdown()
  assert.deepEqual(awake, [true, false, true, false, true, false], 'not released at shutdown')
})
