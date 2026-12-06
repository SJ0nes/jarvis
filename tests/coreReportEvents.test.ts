// `report` and `report-delivered` events as core.ts writes them: the real core and Director tools, with a stand-in
// session host (no claude, no PTY) and a stand-in discordReply. Everything it reads or writes is in a temp folder.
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

function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  const create: typeof createHost = (deps) => ((onExit = deps?.onExit), {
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
  const exit = (id: string): void => {
    if (sessions.delete(id)) onExit?.(id, 1, { requested: false, tail: '' })
  }
  return { create, sent, exit }
}

test('a lead finding is written when handed on, and again only when it reaches the user', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-reportevents-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDirs = { Demo: join(root, 'demo'), Other: join(root, 'other') }
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...Object.values(projectDirs)]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [...Object.values(projectDirs), repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  for (const [name, dir] of Object.entries(projectDirs)) writeFileSync(join(mapDir, 'Projects', `${name}.md`), `---\nfolder: '${dir}'\n---\n\n# ${name}\n`)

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

  const host = standInHost()
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  let bot: 'ready' | 'error' = 'ready'
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create, discordReply: () => {}, discordStatus: () => ({ state: bot, reason: '' }) })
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

  const transcriptOf = (id: string): string => join(root, `${id}.jsonl`)
  const write = (id: string, record: object): void => appendFileSync(transcriptOf(id), JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, transcript_path: transcriptOf(id), ...extra }) })
    assert.equal(r.status, 204)
  }

  let taken = 0
  let seq = 0
  const toDirector = (): string[] => host.sent.filter((s) => s.id === 'director').map((s) => s.text)
  const nextMessage = async (): Promise<string> => {
    for (let i = 0; i < 40 && toDirector().length <= taken; i++) await advance(500)
    assert.ok(toDirector().length > taken, 'nothing was typed into the Director')
    return toDirector()[taken++]
  }
  const answer = async (message: string, reply: string, during?: () => Promise<unknown>): Promise<void> => {
    const n = ++seq
    await hook('director', 'UserPromptSubmit', { prompt: message })
    await during?.()
    write('director', { type: 'user', uuid: `u${n}`, message: { content: message } })
    write('director', { type: 'assistant', uuid: `a${n}`, message: { id: `m${n}`, content: [{ type: 'text', text: reply }] } })
    write('director', { type: 'system', subtype: 'turn_duration', uuid: `d${n}` })
    await hook('director', 'Stop')
    await advance(1000)
  }
  const startLead = async (project: string): Promise<string> => {
    const id = `lead-${project.toLowerCase()}`
    writeFileSync(transcriptOf(id), '')
    assert.match(await tool('start_lead', { project, goal: `The ${project} goal.`, estimate_minutes: 600, estimate_tokens: 5_000_000 }), /^Started lead/)
    await hook(id, 'SessionStart', { source: 'startup' })
    await advance(2000)
    write(id, { type: 'user', message: { content: host.sent.filter((s) => s.id === id).at(-1)!.text } })
    await advance(6000)
    return id
  }
  const leadTurn = async (id: string): Promise<void> => {
    await hook(id, 'UserPromptSubmit', { prompt: 'go' })
    await advance(500)
    await hook(id, 'Stop')
  }

  type Line = { kind: string; report: string; lead: string; project: string; taskId: string | null; channel?: string }
  const lines = (): Line[] => readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line).filter((l) => l.kind.startsWith('report'))
  const reports = (): Line[] => lines().filter((l) => l.kind === 'report')
  const channels = (report: string): string[] => lines().filter((l) => l.kind === 'report-delivered' && l.report === report).map((l) => l.channel!).sort()

  assert.equal(core.startDirector(), null)
  writeFileSync(transcriptOf('director'), '')
  assert.ok(await core.tell('I am at the desk'))
  await answer(await nextMessage(), 'Hello.')

  // A silent Director: a report with no report-delivered.
  const demo = await startLead('Demo')
  await leadTurn(demo)
  await answer(await nextMessage(), 'ok')
  assert.equal(reports().length, 1)
  const silent = reports()[0]
  assert.deepEqual([silent.lead, silent.project, typeof silent.taskId], [demo, 'Demo', 'string'])
  assert.deepEqual(channels(silent.report), [])

  // The desk, and the inbox when the Director files it during the same turn: one line per channel.
  await leadTurn(demo)
  await answer(await nextMessage(), 'Demo has a finding.', async () => {
    await tool('file_report', { project: 'Demo', summary: 'Sign this off.' })
    await tool('file_report', { project: 'Demo', summary: 'And this.' })
  })
  assert.deepEqual(channels(reports()[1].report), ['desk', 'inbox'])
  assert.deepEqual(channels(silent.report), [], 'a later reply delivered an earlier report')

  // Batched news: every report in the one message is delivered by its reply.
  const other = await startLead('Other')
  assert.ok(await core.tell('one moment'))
  const busy = await nextMessage()
  await answer(busy, 'ok', async () => {
    await leadTurn(demo)
    await leadTurn(other)
    await advance(5000)
  })
  await answer(await nextMessage(), 'Both have finished a step.')
  assert.equal(reports().length, 4)
  assert.deepEqual(reports().slice(2).map((r) => channels(r.report)), [['desk'], ['desk']])

  // Jarvis's own line that a task has finished.
  await leadTurn(other)
  await answer(await nextMessage(), 'ok')
  const closing = reports().at(-1)!
  assert.deepEqual(channels(closing.report), [])
  await tool('close_task', { id: other, outcome: 'done', why: 'test' })
  assert.deepEqual(channels(closing.report), ['desk'])
  assert.equal(reports().length, 5)

  // Discord.
  assert.ok(await core.tellFromDiscord('hello'))
  await answer(await nextMessage(), 'Hello.')
  await leadTurn(demo)
  await answer(await nextMessage(), 'Demo has another finding.')
  assert.deepEqual(channels(reports().at(-1)!.report), ['desk', 'discord'])
  bot = 'error'
  await leadTurn(demo)
  await answer(await nextMessage(), 'Demo has one while the bot is down.')
  assert.deepEqual(channels(reports().at(-1)!.report), ['desk'], 'a bot that is not connected delivers nothing')
  bot = 'ready'

  // The phone: a turn Jarvis did not type comes from the Claude app, and replies to events then follow it.
  await answer('typed in the app', 'Hello phone.')
  await leadTurn(demo)
  await answer(await nextMessage(), 'Demo has a third finding.')
  assert.deepEqual(channels(reports().at(-1)!.report), ['phone'])

  // A question the Director leaves unsettled is filed to the inbox when the lead goes.
  write(demo, { type: 'assistant', uuid: 'q1', message: { id: 'q1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Should I delete the old folder?' }] } })
  await leadTurn(demo)
  await answer(await nextMessage(), 'ok')
  const asked = reports().at(-1)!
  assert.deepEqual(channels(asked.report), [])
  host.exit(demo)
  await advance(2000)
  assert.deepEqual(channels(asked.report), ['inbox'])

  assert.ok(!readFileSync(join(dataDir, 'events.jsonl'), 'utf8').includes('finding'), 'message text in the events')
})
