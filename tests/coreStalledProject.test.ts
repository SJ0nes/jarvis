// The wiring of the stalled-project watch in core.ts: the real core and Director tools, with a stand-in session host (no
// claude, no PTY) and a stand-in notify. Everything it reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync,mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

test('a project stalled on nothing wakes the Director once, then gets one inbox item, once', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-stalled-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), join(projectDir, 'docs')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [projectDir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)
  writeFileSync(join(projectDir, 'docs', 'progress.md'), '## Blocked\n- A private blocker.\n## Next\n- A private item.\n')
  writeFileSync(join(dataDir, 'tasks.jsonl'), JSON.stringify({ at: new Date(Date.now() - 1000).toISOString(), kind: 'task-end', project: 'Demo' }) + '\n')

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
  const minutes = (n: number): Promise<void> => advance(n * 60_000)

  const items: DiscordItem[] = []
  const filed = (): Extract<DiscordItem, { kind: 'question' }>[] =>
    items.flatMap((i) => (i.kind === 'question' && i.question.startsWith('Demo has stopped') ? [i] : []))
  const host = standInHost()
  const wakes = (): number => host.sent.join('\n').split('Stalled: Demo').length - 1
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const make = (): ReturnType<typeof createCore> => createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create, notify: (item) => void items.push(item) })
  let core = await make()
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
  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, ...extra }) })
    assert.equal(r.status, 204)
  }

  const hookDirector = async (id: string): Promise<void> => {
    await hook(id, 'SessionStart', { source: 'startup' })
    await hook(id, 'UserPromptSubmit', { prompt: 'OK?' })
    await advance(2000)
    await hook(id, 'Stop')
  }
  assert.equal(core.startDirector(), null)
  await hookDirector(host.ids().find((x) => x === 'director' || x === 'front')!)

  await minutes(1.5)
  assert.equal(wakes(), 0, 'woken before two minutes')
  await minutes(2)
  assert.equal(wakes(), 1)
  assert.match(host.sent.join('\n'), /its progress file lists Blocked \(1\), Next \(1\)\./)
  assert.doesNotMatch(host.sent.join('\n'), /private/)

  // The Director files an item: nothing is filed by Jarvis.
  // The call waits on a mocked timer for an answer: move the clock until it gives up.
  const state = { waiting: true }
  const ask = tool('ask_user', { question: 'Which way for Demo?', project: 'Demo', wait_seconds: 0 }).finally(() => void (state.waiting = false))
  while (state.waiting) await advance(500)
  await ask
  await minutes(15)
  assert.equal(filed().length, 0, 'filed although an item is open')
  assert.equal(wakes(), 1)
  const asked = items.find((i) => i.kind === 'question' && i.question.startsWith('Which way'))
  assert.ok(asked?.kind === 'question' && core.answerByUser(asked.id, 'The first one.'))

  // Stalled again, woken again; a lead started before the filing cancels it.
  await minutes(3)
  assert.equal(wakes(), 2)
  const started = await core.startLead('Demo', 'A private goal sentence.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  await hook(started.id, 'SessionStart', { source: 'startup' })
  await advance(2000)
  await hook(started.id, 'UserPromptSubmit', { prompt: 'go' })
  await minutes(15)
  assert.equal(filed().length, 0, 'filed although a lead is working')

  // Its task closes: a new closed task, woken then filed.
  await hook(started.id, 'Stop')
  await tool('close_task', { id: started.id, outcome: 'done', why: 'test' })
  await minutes(3)
  assert.equal(wakes(), 3)
  await minutes(9)
  assert.equal(filed().length, 0, 'filed before ten minutes')
  await minutes(2)
  assert.equal(filed().length, 1)
  const item = filed()[0]
  assert.equal(item.project, 'Demo')
  assert.equal(item.approval, false)
  assert.deepEqual(item.options, [])
  assert.match(item.question, /- A private blocker\./)
  assert.doesNotMatch(item.question, /A private item/)

  // Not again after a restart, nor once the item is gone.
  await core.shutdown()
  core = await make()
  assert.equal(core.startDirector(), null)
  await minutes(15)
  assert.equal(filed().length, 1, 'filed again after a restart')
  const from = host.sent.length
  const director2 = host.ids().find((x) => x === 'director' || x === 'front')!
  await hookDirector(director2)
  assert.ok(core.answerByUser(item.id, 'The first one.'), 'the item did not survive the restart')
  await minutes(1)
  // The event names Jarvis's item by its summary only, never the lead's quoted words.
  const event = host.sent.slice(from).join('\n')
  assert.match(event, /Demo has stopped and nothing is running\./)
  assert.match(event, /The answer approves nothing\./)
  assert.doesNotMatch(event, /private blocker/)
  await minutes(15)
  assert.equal(filed().length, 1, 'filed again for the same closed task')
  assert.equal(wakes(), 3, 'woken again for the same closed task')

  // "leave it" on the Director's own item: that closed task is never chased, also after a restart.
  appendFileSync(join(dataDir, 'tasks.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'task-end', project: 'Demo' }) + '\n')
  await core.shutdown()
  core = await make()
  assert.equal(core.startDirector(), null)
  const before = items.length
  // The Director's tools of the new core.
  const again = new Client({ name: 'test2', version: '1' })
  t.after(() => again.close())
  const next = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as typeof mcp
  await again.connect(new StreamableHTTPClientTransport(new URL(next.mcpServers.jarvis.url)))
  const second = { waiting: true }
  const asked2 = again
    .callTool({ name: 'ask_user', arguments: { question: 'Carry on with Demo?', project: 'Demo', wait_seconds: 0 } })
    .finally(() => void (second.waiting = false))
  for (let i = 0; i < 1000 && second.waiting; i++) await advance(500)
  await asked2
  const mine = items.slice(before).find((i) => i.kind === 'question' && i.question.startsWith('Carry on'))
  assert.ok(mine?.kind === 'question' && core.answerByUser(mine.id, 'No, leave it for now.'))
  await minutes(15)
  assert.equal(wakes(), 3, 'woken after "leave it"')
  await core.shutdown()
  core = await make()
  assert.equal(core.startDirector(), null)
  await minutes(15)
  assert.equal(wakes(), 3, 'woken after "leave it" and a restart')
  assert.equal(filed().length, 1, 'filed after "leave it"')
})
