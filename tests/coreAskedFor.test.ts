// A task the user asked to hear about (tell_when_done) reaches the Director, and so the user, even while the topic is
// another project; one they did not ask about stays quiet. Real core and Director tools, stand-in session host.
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

/** Records what the core would have typed into each session; `crash` ends one on its own, as if it died. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  const exit = (id: string, requested: boolean): void => {
    if (sessions.delete(id)) onExit?.(id, 0, { requested, tail: '' })
  }
  const create: typeof createHost = (deps) => ((onExit = deps?.onExit), {
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push({ id, text })
      return sessions.has(id)
    },
    stop: async (id) => exit(id, true),
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  return { create, sent, crash: (id: string) => exit(id, false) }
}

test('a tell_when_done task off the topic is delivered, not quiet or held', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-asked-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const names = ['Demo', 'Quiet', 'Done', 'Gone', 'Halt']
  const dirs = names.map((n) => join(root, n.toLowerCase()))
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...dirs]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [...dirs, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  names.forEach((n, i) => writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${dirs[i]}'\n---\n\n# ${n}\n`))
  for (const d of dirs) {
    mkdirSync(join(d, 'docs'))
    writeFileSync(join(d, 'docs', 'progress.md'), 'Started.\n')
  }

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
  const replies: string[] = []
  let held = 0
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 0] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create }, (e) => {
    if (e.kind === 'reply') replies.push(e.text)
    if (e.kind === 'held') held = e.count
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
  const woke = (): string => {
    const all = host.sent.filter((s) => s.id === 'director').map((s) => s.text)
    const fresh = all.slice(taken)
    taken = all.length
    return fresh.join('\n')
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
  let seq = 0
  const say = (id: string, text: string): void =>
    write(id, { type: 'assistant', message: { id: `m${++seq}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const turn = async (id: string, reply: string): Promise<string> => {
    woke()
    await hook(id, 'UserPromptSubmit', { prompt: 'go' })
    await advance(500)
    say(id, reply)
    await hook(id, 'Stop')
    await advance(8000)
    return woke()
  }
  /** Asks to be told when the lead's current task is done. */
  const askToHear = async (id: string): Promise<void> => {
    assert.equal(await tool('message_lead', { id, text: 'Carry on.', tell_when_done: true }), `Sent to ${id}.`)
    write(id, { type: 'user', message: { content: 'Carry on.' } })
    await advance(6000)
  }

  assert.equal(core.startDirector(), null)
  const quiet = await startLead('Quiet')
  const done = await startLead('Done')
  const gone = await startLead('Gone')
  await tool('set_topic', { topic: 'Demo' })
  woke()

  // Not asked: off-topic progress stays quiet.
  assert.match(await turn(quiet, 'Should I carry on?'), /\[quiet: .*Quiet lead/)

  // Asked: the turn end comes through as news the user wanted, not marked quiet, and nothing is held.
  await askToHear(done)
  const ev = await turn(done, 'Found three causes.')
  assert.match(ev, /\[asked for: Tester is on Demo but asked to hear when this is done\].*Done lead/)
  assert.doesNotMatch(ev, /\[quiet:/)
  assert.equal(held, 0, 'asked-for news was held')

  // Closing it: the Director gives the findings; Jarvis does not announce it first.
  const before = replies.length
  const closed = await tool('close_task', { id: done, outcome: 'done', why: 'test' })
  assert.match(closed, /give the findings/)
  assert.doesNotMatch(closed, /Do not announce it/)
  assert.deepEqual(replies.slice(before).filter((r) => /Done lead has finished/.test(r)), [], 'Jarvis announced the finish itself')

  // Stopped, not finished: nothing to give, so no findings asked for.
  const halt = await startLead('Halt')
  await askToHear(halt)
  const stopped = await tool('close_task', { id: halt, outcome: 'stopped', why: 'test' })
  assert.match(stopped, /^Recorded: lead-halt stopped/)
  assert.doesNotMatch(stopped, /give the findings/)

  // The session ends with the task still open: delivered, not held, and not announced by Jarvis.
  await askToHear(gone)
  woke()
  const mark = replies.length
  host.crash(gone)
  await advance(8000)
  const exit = woke()
  assert.match(exit, /\[asked for: .*\].*Its session has ended: give Tester what it found/)
  assert.doesNotMatch(exit, /close it/)
  assert.doesNotMatch(exit, /\[quiet:/)
  assert.equal(held, 0, 'the exit was held')
  assert.deepEqual(replies.slice(mark).filter((r) => /Gone lead has ended/.test(r)), [], 'Jarvis announced the exit itself')
})
