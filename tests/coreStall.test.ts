// The wiring of the stall ping in core.ts: the real core, its real hook endpoint and Director tools, with a stand-in
// session host (no claude, no PTY) and a stand-in notify, so nothing is sent anywhere. Everything it reads or writes
// is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { DiscordItem } from '../src/main/discord.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

/** Records which sessions the core started and what it would have typed into them. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: string[] = []
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push(text)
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
  return { create, sent, ids: () => [...sessions.keys()] }
}

test('the stall ping follows the real hooks, the queue, retask and the budget pause', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-stall-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), projectDir]) mkdirSync(d, { recursive: true })
  // Claude's settings and trust list are read from the home folder; no brief and no post watcher.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [projectDir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)

  // The status service has no stop of its own: note every server that listens, to close them all at the end.
  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  /** Moves the mocked clock on, letting promises and file reads run between steps. */
  const advance = async (ms: number): Promise<void> => {
    for (let done = 0; done < ms; done += 500) {
      t.mock.timers.tick(500)
      await new Promise((r) => setImmediate(r))
    }
  }

  const items: DiscordItem[] = []
  const summaries = (): string[] => items.flatMap((i) => (i.kind === 'stalled' ? [i.summary] : []))
  const host = standInHost()
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create, notify: (item) => void items.push(item) })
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
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  /** Posts a Claude Code hook event for a session, as its own hooks would. */
  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, ...extra }) })
    assert.equal(r.status, 204)
  }

  // No open task and nothing queued: silent however long it goes on.
  await advance(360_000)
  assert.deepEqual(summaries(), [], 'pinged with nothing expected')

  // A queued start that is not due yet: nothing is expected of it, and it is not counted below. (A due entry is taken
  // out by the queue's own timer within a minute, so counting due ones is covered in stallWatch.test.ts.)
  const queued = await tool('queue_lead', { project: 'Demo', goal: 'A private queued sentence.', estimate_minutes: 10, estimate_tokens: 5000, after_minutes: 5000 })
  const queueId = /Queued as (s\d+)/.exec(queued)![1]
  await advance(305_000)
  assert.deepEqual(summaries(), [], 'pinged for a start queued far ahead')

  // A working lead.
  const started = await core.startLead('Demo', 'A private goal sentence.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  const id = started.id
  await hook(id, 'SessionStart', { source: 'startup' })
  await advance(2000)
  await hook(id, 'UserPromptSubmit', { prompt: 'go' })
  await advance(360_000)
  assert.equal(summaries().length, 0, 'pinged while the lead worked')

  // Its turn ends with a shell still running, then with nothing.
  await hook(id, 'Stop', { background_tasks: [{ status: 'running' }] })
  await advance(360_000)
  assert.equal(summaries().length, 0, 'pinged with background work running')
  await hook(id, 'Stop')
  await advance(298_000)
  assert.equal(summaries().length, 0, 'pinged before five minutes')
  await advance(5000)
  assert.equal(summaries().length, 1, 'no ping after five quiet minutes')
  assert.match(summaries()[0], /5 min\. Open tasks: Demo lead\.$/)
  assert.doesNotMatch(summaries().join(), /private/)
  await tool('cancel_queued', { id: queueId, why: 'test' })

  // A Director (or front voice) turn does not make the same stall ping again.
  assert.equal(core.startDirector(), null)
  const jarvis = host.ids().find((x) => x === 'director' || x === 'front')!
  await hook(jarvis, 'UserPromptSubmit', { prompt: 'OK?' })
  await advance(2000)
  await hook(jarvis, 'Stop')
  await advance(360_000)
  assert.equal(summaries().length, 1, 'a Director turn re-armed the ping')

  // The lead working again, then idle, is a new stall.
  await hook(id, 'UserPromptSubmit', { prompt: 'more' })
  await advance(2000)
  await hook(id, 'Stop')
  await advance(305_000)
  assert.equal(summaries().length, 2, 'not re-armed by the lead working')

  // A progress file written before the task says nothing; one written during it is counted, never quoted.
  const progress = join(projectDir, 'docs', 'progress.md')
  mkdirSync(join(projectDir, 'docs'))
  writeFileSync(progress, '## Next\n- A private item.\n')
  utimesSync(progress, new Date(0), new Date(0))
  const listed = /finished a turn[^\n]*Its progress file still lists work: Next \(1\)\./
  const turn = async (): Promise<string> => {
    const from = host.sent.length
    await hook(id, 'UserPromptSubmit', { prompt: 'next' })
    await advance(2000)
    await hook(id, 'Stop')
    await advance(10_000)
    return host.sent.slice(from).join('\n')
  }
  const stale = await turn()
  assert.match(stale, /finished a turn/)
  assert.doesNotMatch(stale, /still lists work/)
  utimesSync(progress, new Date(Date.now()), new Date(Date.now()))
  const fresh = await turn()
  assert.match(fresh, listed)
  assert.doesNotMatch(fresh, /private item/)
  rmSync(progress)

  // A turn that dies on an API error fires StopFailure instead of Stop: the lead is at rest, not working.
  await hook(id, 'UserPromptSubmit', { prompt: 'again' })
  await advance(2000)
  const transcript = join(root, 'lead.jsonl')
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), isApiErrorMessage: true, error: 'server_error', message: { content: [{ type: 'text', text: 'API Error: 529 "Overloaded"' }] } }) + '\n')
  await hook(id, 'StopFailure', { error: 'server_error', transcript_path: transcript })
  await advance(305_000)
  assert.equal(summaries().length, 3, 'no ping after a turn died on an API error')
  assert.ok(host.sent.some((x) => /finished a turn[^\n]*The turn ended with an error \(Claude Code's words, data\): "API Error: 529 'Overloaded'"/.test(x)), 'the Director was not told of the error')

  // Nor is it left unwoken when background work is still listed and nothing is asked.
  const before = host.sent.length
  await hook(id, 'UserPromptSubmit', { prompt: 'once more' })
  await advance(2000)
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error: 500' }] } }) + '\n' + JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: new Date().toISOString() }) + '\n')
  await hook(id, 'Stop', { background_tasks: [{ status: 'running' }] })
  await advance(10_000)
  assert.ok(host.sent.slice(before).some((x) => /The turn ended with an error \(Claude Code's words, data\): "API Error: 500"/.test(x)), 'an error turn with background work did not wake the Director')
  await hook(id, 'Stop')

  // Paused for its budget: nothing is expected of it.
  await hook(id, 'UserPromptSubmit', { prompt: 'on' })
  await advance(2000)
  t.mock.timers.setTime(Date.now() + 20 * 60 * 60_000)
  await advance(61_000)
  assert.ok(host.sent.some((x) => /pause/i.test(x)), 'the task was not paused')
  await hook(id, 'Stop')
  await advance(360_000)
  assert.equal(summaries().length, 3, 'pinged for a paused task')

  // A retask waiting for its compaction counts as work.
  assert.match(await tool('retask', { id, goal: 'Another private sentence.', estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' }), /is compacting/)
  await advance(360_000)
  assert.equal(summaries().length, 3, 'pinged while a retask waited for its compaction')
})
