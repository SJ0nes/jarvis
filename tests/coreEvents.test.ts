// The events core.ts writes for the daily review: the real core and Director tools, with a stand-in session host (no
// claude, no PTY). Everything it reads or writes is in a temp folder, the home folder included.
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

/** Records what the core would have typed into each session; `exit` ends one as the real host reports it. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  const create: typeof createHost = (deps) => {
    onExit = deps?.onExit
    return {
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
    }
  }
  const exit = (id: string): void => {
    sessions.delete(id)
    onExit?.(id, 1, { requested: false, tail: '' })
  }
  return { create, sent, exit }
}

test('a start, a retask and an exit are written as events', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-events-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), projectDir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [projectDir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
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
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: host.create })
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

  type Line = { kind: string; lead: string; project: string; taskId: string | null; state?: string; why?: string; via?: string }
  const lines = (): Line[] => readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line)
  const states = (): string[] => lines().filter((l) => l.kind === 'lead-state').map((l) => (l.why ? `${l.state}: ${l.why}` : l.state!))
  const goals = (): string[] => lines().filter((l) => l.kind.startsWith('goal-')).map((l) => [l.kind, l.via, l.why].filter(Boolean).join(' '))

  const started = await core.startLead('Demo', 'The first goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  const id = started.id
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
  const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
  const hook = async (body: object): Promise<void> => {
    const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: 's1', transcript_path: transcript, ...body }) })
    assert.equal(r.status, 204)
  }
  await advance(1000)
  assert.deepEqual(goals(), ['goal-queued start'])
  assert.deepEqual(states(), ['idle: starting'])
  await hook({ hook_event_name: 'SessionStart', source: 'startup' })
  await advance(2000)
  assert.deepEqual(goals(), ['goal-queued start', 'goal-sent start'])
  const typed = (): string[] => host.sent.filter((s) => s.id === id).map((s) => s.text)
  write({ type: 'user', message: { content: typed()[0] } })
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: typed()[0] })
  await advance(6000)
  assert.equal(states().at(-1), 'working')
  await hook({ hook_event_name: 'Stop' })
  await advance(6000)
  assert.equal(states().at(-1), 'idle: task open')
  const settled = states().length
  await advance(10_000)
  assert.equal(states().length, settled, 'an unchanged state was written again')

  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const retask = (goal: string) => client.callTool({ name: 'retask', arguments: { id, goal, estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })

  await retask('The second goal.')
  await advance(2000)
  assert.equal(states().at(-1), 'idle: waiting for compaction')
  write({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } })
  await advance(COMPACT_POLL_MS + 2000)
  assert.deepEqual(goals().slice(2), ['goal-queued retask', 'goal-sent retask'])
  const newGoal = typed().find((x) => x.startsWith('New goal from Jarvis'))!
  write({ type: 'user', message: { content: newGoal } })
  await advance(6000)

  // A goal still waiting when another replaces it, and that one when the lead dies.
  await retask('The third goal.')
  await retask('The fourth goal.')
  host.exit(id)
  await advance(5000)
  assert.deepEqual(goals().slice(4), ['goal-queued retask', 'goal-gave-up retask retasked first', 'goal-queued retask', 'goal-gave-up retask lead exited'])
  assert.equal(states().at(-1), 'exited')
  assert.equal(states().filter((s) => s === 'exited').length, 1)
  const all = lines()
  assert.ok(all.every((l) => l.lead === id && l.project === 'Demo' && 'taskId' in l))
  assert.ok(!readFileSync(join(dataDir, 'events.jsonl'), 'utf8').includes('goal.'), 'goal text in the events')
})
