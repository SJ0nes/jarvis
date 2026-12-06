// The wiring of retask in core.ts: the real core and the real Director tool, with a stand-in session host (no claude,
// no PTY). Everything it reads or writes is in a temp folder, the home folder included.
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
import { compactCommand, COMPACT_POLL_MS } from '../src/main/retaskWait.ts'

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

test('retask types the new goal once, and only after a manual compaction', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-retask-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), projectDir]) mkdirSync(d, { recursive: true })
  // Claude's settings and trust list are read from the home folder; no brief and no post watcher.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [projectDir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, '')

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
  const write = (record: object): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
  const boundary = (trigger: 'auto' | 'manual'): void => write({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger } })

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

  // A running lead, started by the core, whose hooks have reported its transcript.
  const started = await core.startLead('Demo', 'The first goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  const id = started.id
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
  const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
  const sessionStart = async (source: 'startup' | 'compact'): Promise<void> => {
    const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 's1', transcript_path: transcript }) })
    assert.equal(r.status, 204)
  }
  await sessionStart('startup')
  await advance(2000)
  const typed = (): string[] => host.sent.filter((s) => s.id === id).map((s) => s.text)
  assert.equal(typed().length, 1)
  assert.match(typed()[0], /^Goal from Jarvis: The first goal\./)
  write({ type: 'user', message: { content: typed()[0] } })
  // A manual compaction from before the retask is not this one.
  boundary('manual')
  await advance(2000)

  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const goal = 'The second goal, a different one.'
  const newGoals = (): string[] => typed().filter((x) => x.startsWith('New goal from Jarvis'))

  const before = performance.now()
  const answer = (await client.callTool({ name: 'retask', arguments: { id, goal, estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })) as { content: { text: string }[] }
  assert.ok(performance.now() - before < 1000, 'retask did not return at once')
  assert.match(answer.content[0].text, /is compacting/)
  assert.deepEqual(typed().slice(1), [compactCommand(goal)])
  type Entry = { kind: string; taskId: string; lead: string; goal?: string; at: string }
  const taskLog = (): Entry[] => readFileSync(join(dataDir, 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry).filter((e) => /^task-(start|queued|end|dropped)$/.test(e.kind))
  // While compacting the new goal is on record, written before the old task's end.
  assert.deepEqual(taskLog().map((e) => e.kind), ['task-start', 'task-queued', 'task-end'])
  const waiting = taskLog()[1]
  assert.equal(waiting.goal, goal)
  assert.equal(waiting.lead, id)
  assert.ok(!Number.isNaN(Date.parse(waiting.at)))

  await advance(60_000)
  assert.deepEqual(newGoals(), [], 'typed with no compaction since the retask')
  boundary('auto')
  await advance(30_000)
  assert.deepEqual(newGoals(), [], 'typed after an auto compaction')

  boundary('manual')
  await advance(COMPACT_POLL_MS + 2000)
  assert.equal(newGoals().length, 1, 'not typed after the manual compaction')
  assert.ok(newGoals()[0].includes(goal))
  // The lead takes it, so the goal watch has no reason to type it again.
  write({ type: 'user', message: { content: newGoals()[0] } })
  await advance(180_000)
  await sessionStart('compact')
  await advance(10_000)
  assert.equal(newGoals().length, 1, 'typed more than once')
  assert.equal(typed().filter((x) => x.startsWith('/compact')).length, 1)
  assert.equal(taskLog().at(-1)?.kind, 'task-start')
  assert.equal(taskLog().at(-1)?.taskId, waiting.taskId)

  // A goal replaced while it waits, and one whose task is closed while it waits, are both recorded as dropped.
  const again = async (next: string): Promise<string> => {
    await advance(1000)
    await client.callTool({ name: 'retask', arguments: { id, goal: next, estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })
    return taskLog().filter((e) => e.kind === 'task-queued').at(-1)!.taskId
  }
  const third = await again('The third goal.')
  const fourth = await again('The fourth goal.')
  await client.callTool({ name: 'close_task', arguments: { id, outcome: 'stopped', why: 'test' } })
  assert.deepEqual(taskLog().filter((e) => e.kind === 'task-dropped').map((e) => e.taskId), [third, fourth])
})
