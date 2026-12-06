// Which sessions load connector tool lists: the real core and Director tools, with a stand-in session host that records
// each start's arguments (no claude, no PTY). Everything it reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/** Records the arguments each session was started with. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const args = new Map<string, string[]>()
  const sent: string[] = []
  const create: typeof createHost = () => ({
    start: (spec, claude) => {
      sessions.set(spec.id, spec)
      args.set(spec.id, claude ?? [])
    },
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
  return { create, args, sent }
}

test('only sessions that need them load connectors', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-connectors-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const names = ['Plain', 'Wanted', 'Web', 'Shared', 'Local', 'Later', 'Mono']
  const dirs = Object.fromEntries(names.map((n) => [n, join(root, n.toLowerCase())]))
  // One project sits inside a larger folder that holds the .mcp.json.
  dirs.Mono = join(root, 'larger', 'mono')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...Object.values(dirs)]) mkdirSync(d, { recursive: true })
  // Claude's settings and trust list are read from the home folder; no brief and no post watcher.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const fwd = (d: string): string => d.replace(/\\/g, '/')
  const config = Object.fromEntries([...Object.values(dirs), repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [fwd(d), { hasTrustDialogAccepted: true } as Record<string, unknown>]))
  config[fwd(dirs.Local)].mcpServers = { example: { type: 'stdio', command: 'example' } }
  config[fwd(dirs.Plain)].mcpServers = {}
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: config }))
  writeFileSync(join(dirs.Shared, '.mcp.json'), JSON.stringify({ mcpServers: {} }))
  writeFileSync(join(root, 'larger', '.mcp.json'), JSON.stringify({ mcpServers: {} }))
  for (const [name, dir] of Object.entries(dirs)) writeFileSync(join(mapDir, 'Projects', `${name}.md`), `---\nfolder: '${dir}'\n---\n\n# ${name}\n`)

  // The status service has no stop of its own: note every server that listens, to close them all at the end.
  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })

  const host = standInHost()
  const logs: string[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'auto' as const, maxLeads: 10 }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create }, (e) => {
    if (e.kind === 'log') logs.push(e.text)
  })
  const clients: Client[] = []
  t.after(async () => {
    for (const c of clients) await c.close()
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  const connect = async (role: 'director' | 'front') => {
    const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', `${role}-mcp.json`), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
    const client = new Client({ name: 'test', version: '1' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
    return async (name: string, args: Record<string, unknown>): Promise<string> =>
      ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
  }
  const strict = (id: string): boolean => {
    const args = host.args.get(id)
    assert.ok(args, `${id} was not started`)
    return args.includes('--strict-mcp-config')
  }

  assert.equal(core.startDirector(), null)
  assert.ok(strict('front'))
  const front = host.args.get('front')!
  assert.match(front[front.indexOf('--mcp-config') + 1], /front-mcp\.json$/)
  await (await connect('front'))('hand_to_director', { request: 'Do a thing.' })
  // The Director, like the front voice, has only Jarvis's own MCP servers: no claude.ai connectors.
  assert.ok(strict('director'))

  const director = await connect('director')
  const task = { goal: 'A goal.', estimate_minutes: 10, estimate_tokens: 50_000 }
  const start = (project: string, extra: Record<string, unknown> = {}): Promise<string> => director('start_lead', { project, ...task, ...extra })
  const own = /own MCP servers/

  const plain = await start('Plain')
  assert.ok(strict('lead-plain'))
  // Only a lead gets Jarvis's plugin, with its light worker agent type.
  const lead = host.args.get('lead-plain')!
  const pluginDir = join(repoDir, 'director', 'plugin')
  assert.ok(lead.includes('--plugin-dir'))
  assert.equal(lead[lead.indexOf('--plugin-dir') + 1], pluginDir)
  assert.ok(!front.includes('--plugin-dir'))
  assert.ok(!host.args.get('director')!.includes('--plugin-dir'))
  assert.equal((JSON.parse(readFileSync(join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string }).name, 'jarvis')
  const worker = readFileSync(join(pluginDir, 'agents', 'worker.md'), 'utf8')
  assert.match(worker, /^name: worker\r?$/m)
  assert.match(worker, /^model: sonnet\r?$/m)
  assert.equal(/^tools: (.*?)\r?$/m.exec(worker)?.[1], 'Read, Edit, Write, Bash, Grep, Glob')
  assert.doesNotMatch(plain, own)
  // The plan check's own note (no reading here), as a lead without servers of its own gets it.
  const planNote = plain.split('tokens. ')[1]
  assert.ok(planNote, plain)
  await start('Wanted', { connectors: true })
  assert.equal(strict('lead-wanted'), false)
  await start('Web', { browser: true })
  assert.ok(strict('lead-web'))
  assert.ok(host.args.get('lead-web')!.includes('--chrome'))
  for (const [project, id] of [['Shared', 'lead-shared'], ['Local', 'lead-local']]) {
    const answer = await start(project)
    assert.equal(strict(id), false, id)
    assert.ok(!host.args.get(id)!.includes('--mcp-config'), id)
    assert.match(answer, own)
    assert.ok(answer.includes(planNote), `the plan note was dropped: ${answer}`)
    assert.ok(logs.some((l) => own.test(l) && l.includes(project)), `no log line for ${project}`)
  }
  // Launch settings: claude.ai connectors are off unless a lead asked for them; mail servers are denied for all.
  const limits = (id: string): { disableClaudeAiConnectors?: boolean; permissions?: { deny?: string[] } } => {
    const args = host.args.get(id)!
    return JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'))
  }
  for (const id of ['director', 'front', 'lead-plain', 'lead-wanted', 'lead-web', 'lead-shared', 'lead-local']) {
    const s = limits(id)
    assert.equal(s.disableClaudeAiConnectors, id === 'lead-wanted' ? undefined : true, id)
    assert.ok(s.permissions?.deny?.includes('mcp__claude_ai_Gmail'), id)
  }

  // Only a sonnet or haiku lead has the advisor tool off. Settings files are rewritten per start: read after each one.
  const advisorOff = (id: string): unknown => {
    const args = host.args.get(id)
    assert.ok(args, `${id} was not started`)
    const file = args[args.indexOf('--settings') + 1]
    const env = (JSON.parse(readFileSync(file, 'utf8')) as { env?: Record<string, string> }).env
    // Every lead, whatever its model, compacts early; the Director and front voice do not.
    assert.equal(env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, id.startsWith('lead-') ? '140000' : undefined, id)
    // A lead's helpers may not start helpers of their own; the Director and front voice are not limited.
    assert.equal(env?.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, id.startsWith('lead-') ? '1' : undefined, id)
    return env?.CLAUDE_CODE_DISABLE_ADVISOR_TOOL
  }
  assert.equal(advisorOff('director'), undefined)
  assert.equal(advisorOff('front'), undefined)
  // No model chosen: the profile's lead model (sonnet by default) decides.
  assert.equal(advisorOff('lead-plain'), '1')
  const restart = async (extra: Record<string, unknown>): Promise<unknown> => {
    assert.equal(await director('stop_lead', { id: 'lead-plain', why: 'A reason.' }), 'Stopped lead-plain.')
    assert.match(await start('Plain', extra), /^Started lead lead-plain /)
    return advisorOff('lead-plain')
  }
  for (const model of ['sonnet', 'opus', 'haiku', 'fable']) assert.equal(await restart({ model }), model === 'sonnet' || model === 'haiku' ? '1' : undefined, model)
  profile.leadModel = 'opus'
  assert.equal(await restart({}), undefined)
  profile.leadModel = 'claude-haiku-5-5'
  assert.equal(await restart({}), '1')

  await director('queue_lead', { project: 'Later', ...task, connectors: true, after_minutes: 1 })
  assert.match(await director('list_queued', {}), /Later .* · connectors · /)
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')).items[0].connectors, true)
  await director('queue_lead', { project: 'Mono', ...task, after_minutes: 1 })
  const news = (): string => host.sent.filter((s) => s.includes('Started the queued Mono task')).join('\n')
  for (let i = 0; i < 600 && !news(); i++) {
    t.mock.timers.tick(500)
    await new Promise((r) => setImmediate(r))
  }
  assert.equal(strict('lead-later'), false)
  assert.equal(strict('lead-mono'), false)
  assert.match(news(), /Started the queued Mono task .* in one line\..*own MCP servers/)
})
