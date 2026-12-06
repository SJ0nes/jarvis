// An unattended run's pings in the real core, with a stand-in session host (no claude, no PTY) and stand-in Discord
// functions, so nothing is sent anywhere. Everything it reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { DiscordItem } from '../src/main/discord.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

test('a run ping reaches Discord and the desk, and only the user marks the run report read',{ timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-runpings-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const demoDir = join(root, 'demo')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), demoDir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  const trusted = [demoDir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${demoDir}'\n---\n\n# Demo\n`)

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
  const create: typeof createHost = (deps) => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: (id, text) => (sent.push({ id, text }), Promise.resolve(sessions.has(id))),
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

  const dms: string[] = []
  const notified: DiscordItem[] = []
  const events: CoreEvent[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore(
    { repoDir, dataDir, profile, remote: false, createHost: create, discordSend: async (line) => (dms.push(line), { ok: true }), notify: (i) => void notified.push(i) },
    (e) => void events.push(e)
  )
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

  // The user is here now, so what follows is done while they are away.
  core.answerByUser('q999', 'here')

  const agreed = { id: 'a', title: 'Fix it', minutes: 30, tokens: 1000, after: [], approvedBy: 'user' }
  const second = { ...agreed, id: 'b', title: 'Then this' }
  await tool('run_save', { projects: [{ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [agreed, second] }] })
  assert.match(await tool('run_start'), /open: Demo/)

  const id = 'lead-demo'
  const transcript = join(root, `${id}.jsonl`)
  writeFileSync(transcript, '')
  assert.match(await tool('start_lead', { project: 'Demo', goal: 'The Demo goal.', estimate_minutes: 600, estimate_tokens: 5_000_000, run_task: 'a' }), /^Started lead/)
  assert.match(await tool('start_lead', { project: 'Demo', goal: 'Another.', estimate_minutes: 1, estimate_tokens: 1000, run_task: 'zz' }), /Could not start: .*no task zz/)
  // A start that waits behind the running lead is queued with its run task.
  assert.match(await tool('start_lead', { project: 'Demo', goal: 'Queued.', estimate_minutes: 1, estimate_tokens: 1000, run_task: 'b', after: id }), /Could not start: it waits behind/)
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
  const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
  await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: 'SessionStart', session_id: `s-${id}`, transcript_path: transcript, source: 'startup' }) })
  await advance(2000)
  appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: sent.filter((s) => s.id === id).at(-1)!.text } }) + '\n')
  await advance(6000)

  // The lead was started on run task a, so closing it as done marks that run task too.
  assert.match(await tool('close_task', { id, outcome: 'done', why: 'test' }), /Run task: Recorded: Demo task a done\./)
  assert.match(readFileSync(join(dataDir, 'tasks.jsonl'), 'utf8'), /"task-end"/)
  assert.equal(notified.filter((i) => i.kind === 'finished').length, 1, "the lead task's own ping stays")

  assert.match(await tool('run_task_done', { project: 'Demo', task: 'a', outcome: 'done' }), /already marked done/)

  // The lead ends, the queued start launches and still holds run task b.
  assert.match(await tool('stop_lead', { id, why: 'test' }), /^Stopped/)
  await advance(120_000)
  assert.ok(sessions.has(id), 'the queued start launched')
  assert.match(await tool('start_lead', { project: 'Demo', goal: 'Again.', estimate_minutes: 1, estimate_tokens: 1000, run_task: 'b' }), /already held by lead-demo/)
  // Retasked onto its own run task: its own task does not hold it against itself.
  const own = await tool('retask', { id, goal: 'Same run task.', estimate_minutes: 1, estimate_tokens: 1000, run_task: 'b' })
  assert.doesNotMatch(own, /not given a new goal/)
  assert.match(await tool('close_task', { id, outcome: 'done', why: 'test' }), /Run task: Recorded: Demo task b done\./)
  const line = 'Run: Demo task a (Fix it) done.'
  assert.ok(dms.includes(line), 'Discord got the ping')
  assert.ok(events.some((e) => e.kind === 'reply' && e.text === line), 'the desk got the ping')

  // Back after a gap with the run open: the away report is filed, and is not counted as a prompt.
  t.mock.timers.setTime(Date.now() + 31 * 60_000)
  core.answerByUser('q999', 'back')
  assert.ok(events.some((e) => e.kind === 'question' && e.from === 'away'), 'the away report was filed')

  assert.match(core.runPark({ project: 'Demo', action: 'push', reason: 'needs a yes', command: 'git push', next: 'stopped' }), /^Parked/)
  await tool('file_report', { project: 'Demo', summary: 'Sign this off.' })
  await tool('run_end', { why: 'done' })
  const filed = events.find((e) => e.kind === 'question' && e.from === 'run' && e.question === 'Run report')
  assert.ok(filed?.kind === 'question', 'the report was filed')
  assert.match(await tool('decide', { item: filed.id, decision: 'approve' }), /Only Tester can mark the run report read/)
  assert.equal(core.decideByUser(filed.id, 'approve', ''), 'Marked read.')
  const logged = readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; via?: string })
  for (const kind of ['run-start', 'parked', 'run-end']) assert.ok(logged.some((e) => e.kind === kind), kind)
  // The sign-off is a prompt; the run report only needs reading, so it is not one.
  assert.deepEqual(logged.filter((e) => e.kind === 'prompt-shown').map((e) => e.via), ['report'])
  assert.doesNotMatch(readFileSync(join(dataDir, 'messages.jsonl'), 'utf8'), /Run report: started/)
})
