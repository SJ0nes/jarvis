// A goal still unsent after 3 minutes: the Director is told once why, and the screen shows it until the goal is sent.
// Real core and Director tools, stand-in session host (no claude, no PTY), everything in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'
import { COMPACT_POLL_MS } from '../src/main/retaskWait.ts'

/** Records what the core would have typed into each session. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  const create: typeof createHost = () => ({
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
  })
  return { create, sent }
}

test('a goal stuck in the queue is reported once after 3 minutes, and the reason clears when it is sent', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-stuck-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), projectDir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [projectDir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, '')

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
  const write = (record: object): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')

  const host = standInHost()
  const logs: string[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 0] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create }, (e) => {
    if (e.kind === 'log') logs.push(e.text)
  })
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

  assert.equal(core.startDirector(), null)
  const started = await core.startLead('Demo', 'The first goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  const id = started.id
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
  const url = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
  const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', transcript_path: transcript }) })
  assert.equal(r.status, 204)
  await advance(2000)
  const typed = (): string[] => host.sent.filter((s) => s.id === id).map((s) => s.text)
  write({ type: 'user', message: { content: typed()[0] } })
  // An earlier turn with a slow Stop hook, then one whose reply is written while that hook still holds it open.
  write({ type: 'system', subtype: 'stop_hook_summary', hookInfos: [{ command: 'run-slow-checks', durationMs: 240_000 }] })
  write({ type: 'system', subtype: 'turn_duration' })
  write({ type: 'user', message: { content: 'Carry on.' } })
  write({ type: 'assistant', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } })
  await advance(8000)

  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  await client.callTool({ name: 'retask', arguments: { id, goal: 'The second goal.', estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })

  const told = (): number => host.sent.filter((s) => s.id === 'director').map((s) => s.text).join('\n').split('has not been sent after').length - 1
  const why = (): string | undefined => core.sessions().find((s) => s.id === id)?.unsentWhy
  await advance(150_000)
  assert.equal(told(), 0, 'told before the threshold')
  assert.equal(why(), undefined)

  await advance(100_000)
  assert.equal(told(), 1)
  const reason = 'its turn is still held open, probably by a Stop hook still running: "run-slow-checks" (the slowest recent one, 240 s)'
  assert.equal(why(), reason)
  const all = host.sent.filter((s) => s.id === 'director').map((s) => s.text).join('\n')
  assert.ok(all.includes(`(${id}): its new goal has not been sent after`), all)
  assert.ok(all.includes('do not close its task'), all)

  await advance(180_000)
  assert.equal(told(), 1, 'told again on a later tick')
  assert.equal(why(), reason)

  const before = logs.length
  write({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } })
  await advance(COMPACT_POLL_MS + 2000)
  assert.ok(typed().some((x) => x.startsWith('New goal from Jarvis')))
  assert.equal(why(), undefined)
  assert.ok(logs.length > before, 'the screen was not told to refresh')
})
