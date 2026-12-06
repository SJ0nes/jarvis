// An approval ask while an unattended run is open is parked: the real core and Director tools with a stand-in session
// host, nothing sent anywhere. Everything it reads or writes is in a temp folder, the home folder included.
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
import { saveRun } from '../src/main/run.ts'
import { actionKey } from '../src/main/waiting.ts'

test('an approval ask while a run is open is parked, and is asked as before otherwise', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-corepark-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const demoDir = join(root, 'demo')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), demoDir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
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
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: (id) => Promise.resolve(sessions.has(id)),
    stop: (id) => Promise.resolve(void sessions.delete(id)),
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  const pings: { kind: string }[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: create, discordReply: () => undefined, notify: (item) => void pings.push(item) })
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
  const transcript = join(root, 'lead-demo.jsonl')
  const hook = async (event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', 'lead-demo.json'), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: 's-lead-demo', transcript_path: transcript, ...extra }) })
    assert.equal(r.status, 204)
  }

  assert.equal(core.startDirector(), null)
  writeFileSync(join(root, 'director.jsonl'), '')
  writeFileSync(transcript, '')
  assert.match(await tool('start_lead', { project: 'Demo', goal: 'The Demo goal.', estimate_minutes: 600, estimate_tokens: 5_000_000 }), /^Started lead/)
  await hook('SessionStart', { source: 'startup' })
  await advance(2000)
  appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: 'The Demo goal.' } }) + '\n')
  await advance(6000)

  const refuse = async (command: string): Promise<string> => {
    const input = { command }
    await hook('UserPromptSubmit', { prompt: 'go' })
    appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: 'lead-demo', session: 's-lead-demo', tool: 'Bash', input, key: actionKey('Bash', input), at: Date.now(), reason: 'push' }) + '\n')
    await hook('Stop')
    await advance(2000)
    return actionKey('Bash', input)
  }
  const ask = async (key: string): Promise<string> => {
    const call = { done: false }
    const asking = tool('ask_user', { question: 'May Demo push?', options: ['Yes', 'No'], approval_key: key }).then((text) => ((call.done = true), text))
    for (let i = 0; i < 100 && !call.done; i++) await advance(500)
    const said = await asking
    assert.doesNotMatch(said, /^Not asked/, said)
    return core.questions().filter((q) => q.approval).at(-1)!.id
  }
  const parksInLog = (): unknown[] => {
    try {
      return (JSON.parse(readFileSync(join(dataDir, 'run-log.json'), 'utf8')) as { parks: unknown[] }).parks
    } catch {
      return []
    }
  }

  // No standing allow rules for anyone; only the Director's settings carry the marker the guard looks for.
  const settingsOf = (id: string): { permissions?: { allow?: string[] }; env: Record<string, string> } => JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8'))
  const leadSettings = settingsOf('lead-demo')
  assert.equal(leadSettings.permissions?.allow, undefined)
  assert.equal(leadSettings.env.JARVIS_DIRECTOR, undefined)
  assert.equal(leadSettings.env.JARVIS_LEAD, 'lead-demo')
  const directorSettings = settingsOf('director')
  assert.equal(directorSettings.permissions?.allow, undefined)
  assert.equal(directorSettings.env.JARVIS_DIRECTOR, '1')
  assert.equal(directorSettings.env.JARVIS_LEAD, undefined)

  // No run open: asked as before, one question ping, nothing parked.
  const plain = await ask(await refuse('git push origin one'))
  assert.equal(core.questions().find((q) => q.id === plain)!.parked, undefined)
  assert.equal(pings.filter((p) => p.kind === 'question').length, 1)
  assert.deepEqual(parksInLog(), [])
  assert.ok(core.answerByUser(plain, 'No'))

  // A run is open: parked, filed as parked, no question ping.
  const saved = saveRun(dataDir, [{ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [{ id: 'a', title: 'Task a', minutes: 30, tokens: 10_000, after: [], approvedBy: 'user' }] }])
  assert.ok(!('refused' in saved))
  writeFileSync(join(dataDir, 'run-log.json'), JSON.stringify({ version: 1, startedAt: Date.now(), endedAt: null, done: [], parks: [] }))
  const parkedId = await ask(await refuse('git push origin two'))
  assert.equal(core.questions().find((q) => q.id === parkedId)!.parked, true)
  assert.equal(core.questions().find((q) => q.id === parkedId)!.approval, true)
  assert.equal(pings.filter((p) => p.kind === 'question').length, 1, 'a parked question was pinged')
  assert.equal(parksInLog().length, 1)

  // The run is open but the park fails (the run plan cannot be read): the ask is filed as before, not as parked.
  writeFileSync(join(dataDir, 'run.json'), 'not json')
  const unparkedId = await ask(await refuse('git push origin three'))
  assert.equal(core.questions().find((q) => q.id === unparkedId)!.parked, undefined)
  assert.equal(pings.filter((p) => p.kind === 'question').length, 2, 'an unparked question was not pinged')
  assert.equal(parksInLog().length, 1)
})
