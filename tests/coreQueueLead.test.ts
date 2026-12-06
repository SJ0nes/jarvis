// queue_lead's worktree, touches and after. The real core with a stand-in session host; everything it reads or writes is
// in a temp folder. Nothing here starts a worktree lead, so the project needs no git repo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

type Queued = { after?: string; touches?: string[]; worktree?: string; startAt: number }

test('queue_lead takes worktree, touches and after, checked as start_lead checks them', { timeout: 90_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-queuelead-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const demo = join(root, 'demo')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), join(demo, 'docs')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [demo.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${demo}'\n---\n\n# Demo\n`)

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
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
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: create })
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
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
    if (!client.transport) await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
    return r.content[0].text
  }
  const queue = (extra: Record<string, unknown>) => call('queue_lead', { project: 'Demo', goal: 'Later.', estimate_minutes: 60, estimate_tokens: 100_000, ...extra })
  const queued = (): Queued[] => (existsSync(join(dataDir, 'queue.json')) ? (JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')) as { items: Queued[] }).items : [])

  const started = await core.startLead('Demo', 'Main goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  assert.match(await queue({ worktree: '--' }), /^Not queued: The worktree name "--" has no letters or digits/)
  assert.match(await queue({ after: 'lead-nobody' }), /^Not queued: there is no lead lead-nobody running or starting/)
  assert.equal(queued().length, 0)

  assert.match(await queue({ worktree: 'Docs Fix', touches: ['docs/'], after: 'lead-demo' }), /^Queued as s1; Jarvis starts it once it no longer waits behind lead-demo if it fits then/)
  // Waiting behind a lead, it is due now; minutes still count when given, and without after it waits for the reset.
  assert.ok(queued()[0].startAt <= Date.now())
  const from = Date.now()
  assert.match(await queue({ worktree: 'b', after: 'lead-demo', after_minutes: 30 }), /at about \d\d:\d\d or later, once it no longer waits behind lead-demo/)
  await queue({ worktree: 'c' })
  const [, timed, plain] = queued()
  assert.ok(timed.startAt >= from + 30 * 60_000 && timed.startAt <= Date.now() + 30 * 60_000)
  assert.ok(plain.startAt >= from + 60 * 60_000)
  for (const id of ['s2', 's3']) await call('cancel_queued', { id, why: 'test' })
  assert.deepEqual(queued().map((q) => [q.worktree, q.touches, q.after]), [['docs-fix', ['docs/'], 'lead-demo']])
  assert.match(await call('list_queued', {}), /s1 · Demo · worktree docs-fix · due .* · after lead-demo · /)
})
