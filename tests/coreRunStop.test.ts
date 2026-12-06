// An unattended run's budget and stop word in the real core, with a stand-in session host and stand-in Discord, so
// nothing is sent anywhere. Everything it reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

test('an open run over budget queues starts and refuses retask; ending or stopping it holds the queue until resume, not the leads', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-runstop-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const demoDir = join(root, 'demo')
  const otherDir = join(root, 'other')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), demoDir, otherDir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  const trusted = [demoDir, otherDir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${demoDir}'\n---\n\n# Demo\n`)
  writeFileSync(join(mapDir, 'Projects', 'Other.md'), `---\nfolder: '${otherDir}'\n---\n\n# Other\n`)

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
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: (id, text) => (sent.push({ id, text }), Promise.resolve(sessions.has(id))),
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

  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const boot = () => createCore({ repoDir, dataDir, profile, remote: false, createHost: create, discordSend: async () => ({ ok: true }), notify: () => {} }, () => {})
  let core = await boot()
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
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  const start = (project: string): Promise<string> => tool('start_lead', { project, goal: `The ${project} goal.`, estimate_minutes: 600, estimate_tokens: 5_000_000, override_fit: true })

  assert.match(core.stopRun(), /No run is open.*pause/)
  const projects = ['Demo', 'Other'].map((project, n) => ({ project, goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: n + 1, tasks: [] }))
  assert.match(await tool('run_save', { projects, dailyTokens: 100 }), /Daily token budget: 100\./)
  assert.match(await tool('run_start'), /Daily token budget: 100\./)

  const id = 'lead-demo'
  // The ledger reads only transcripts under the CLI's projects folder.
  const transcripts = join(home, '.claude', 'projects', 'demo')
  mkdirSync(transcripts, { recursive: true })
  const transcript = join(transcripts, `${id}.jsonl`)
  writeFileSync(transcript, '')
  assert.match(await start('Demo'), /^Started lead/)
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
  const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
  await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: 'SessionStart', session_id: `s-${id}`, transcript_path: transcript, source: 'startup' }) })
  await advance(2000)
  const line = (entry: Record<string, unknown>): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n')
  line({ type: 'user', message: { content: sent.filter((s) => s.id === id).at(-1)!.text } })
  line({ type: 'assistant', requestId: 'r1', uuid: 'u1', message: { id: 'm1', model: 'claude-sonnet', content: [], usage: { input_tokens: 500, output_tokens: 500 } } })
  // Past the ledger's minimum gap between reads.
  await advance(31_000)

  assert.match(await start('Other'), /allows no new start now: the daily token budget is used up.*queued it as/s)
  assert.match(await tool('retask', { id, goal: 'Another goal.', why: 'next', estimate_minutes: 10, estimate_tokens: 1000 }), /allows no new start now.*not given a new goal/s)
  await advance(61_000)
  assert.ok(!sessions.has('lead-other'), 'the queued start stays queued')

  const held = (): unknown => (JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')) as { items: { held?: boolean }[] }).items[0]?.held
  const retask = (goal: string): Promise<string> => tool('retask', { id, goal, why: 'next', estimate_minutes: 10, estimate_tokens: 1000 })
  assert.match(await tool('run_save', { projects, dailyTokens: 1000 }), /cannot be raised/)
  assert.match(await tool('run_end', { why: 'over' }), /run has ended.*1 queued start is held until the user resumes/s)
  assert.equal(held(), true)
  await advance(61_000)
  assert.ok(!sessions.has('lead-other'), 'ending over budget launches nothing')
  // The same day's count carries into the next run.
  await tool('run_start')
  assert.match(await retask('A second goal.'), /budget is used up/)

  const before = sent.length
  assert.match(core.stopRun(), /run has ended.*1 queued start is held until the user resumes.*carry on/s)
  assert.doesNotMatch(await retask('A third goal.'), /allows no new start|not given a new goal|paused/)
  await advance(130_000)
  assert.ok(!sessions.has('lead-other'), 'the stopped run launches nothing')
  assert.ok(!sent.slice(before).some((s) => s.id === id && /Wind down/.test(s.text)), 'the running lead is left alone')
  assert.equal(core.plan().held, false)
  assert.match(core.stopRun(), /No run is open/)

  await core.shutdown()
  stopDirectorTools()
  core = await boot()
  await advance(130_000)
  assert.equal(held(), true, 'the mark survives a restart')
  assert.ok(!sessions.has('lead-other'))
  core.pausePlan('user')
  core.resumePlan()
  await advance(2000)
  assert.ok(sessions.has('lead-other'), 'resume releases it')
})
