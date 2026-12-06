// The stall look in core.ts: a lead whose transcripts do not grow is reported after three looks, except one that is
// waiting on an open approval for it or is paused over budget. The real core, Director tools and guard decision, with a
// stand-in session host (no claude, no PTY). Everything it reads or writes is in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
// @ts-expect-error plain JavaScript hook script without types
import { decide, refusalRecord } from '../hooks/guard.mjs'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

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

test('the stall look skips a lead with an open approval and a lead paused over budget', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-stallwait-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const names = ['Alpha', 'Bravo', 'Charlie']
  const dirs = Object.fromEntries(names.map((n) => [n, join(root, n.toLowerCase())]))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...Object.values(dirs)]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(Object.values(dirs).map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) }))
  for (const n of names) writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${dirs[n]}'\n---\n\n# ${n}\n`)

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
  const logs: string[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: host.create }, (e) => {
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
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })

  /** A started lead at work on its task; its transcript never grows after this. */
  async function lead(project: string, minutes: number) {
    const transcript = join(root, `${project}.jsonl`)
    const started = await core.startLead(project, 'The goal.', 'sonnet', { minutes, tokens: 5_000_000 })
    assert.ok(!('error' in started), JSON.stringify(started))
    const id = started.id
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
    const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
    const hook = async (body: object): Promise<void> => {
      const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: `s-${project}`, transcript_path: transcript, ...body }) })
      assert.equal(r.status, 204)
    }
    await advance(1000)
    await hook({ hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    const goal = host.sent.find((s) => s.id === id)!.text
    writeFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: goal } }) + '\n')
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
    await advance(6000)
    return { id, project, cwd: dirs[project], hook }
  }

  const alpha = await lead('Alpha', 600)
  const bravo = await lead('Bravo', 600)
  const charlie = await lead('Charlie', 1)

  // Alpha has a refused push and the user has been asked about it: it is waiting on the user.
  const event = { tool_name: 'Bash', tool_input: { command: 'git push origin one' }, cwd: alpha.cwd, session_id: 's-Alpha' }
  const d = decide(event, join(dataDir, 'approvals.json'), join(dataDir, 'rules.json'))
  assert.equal(d.allow, false)
  appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify(refusalRecord(event, d, alpha.id)) + '\n')
  await advance(6000)
  const state = { settled: false }
  const pending = call('ask_user', { question: 'May it?', approval_key: d.key }).finally(() => (state.settled = true))
  while (!state.settled) {
    t.mock.timers.tick(1)
    await new Promise((r) => setImmediate(r))
  }
  await pending
  // The wait for an answer is over and the lead has been written to, so no refusal is waiting: only the open item is left.
  await advance(10_000)
  await alpha.hook({ hook_event_name: 'Stop' })
  await advance(10_000)
  await call('message_lead', { id: alpha.id, text: 'Carry on with the rest while the user decides.' })
  await advance(10_000)
  await alpha.hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Carry on with the rest while the user decides.' })
  await advance(10_000)
  assert.ok(core.questions().some((q) => q.approval), 'the approval is no longer open')

  await advance(25 * 60_000)
  assert.ok(host.sent.some((s) => s.id === charlie.id && /pause/i.test(s.text)), 'Charlie was not paused')
  const stalled = (id: string): boolean => logs.some((l) => l.startsWith(`${id}: no progress for three looks`))
  assert.ok(stalled(bravo.id), 'a lead with no growth was not reported')
  assert.ok(!stalled(alpha.id), 'a lead with an open approval was reported as stalled')
  assert.ok(!stalled(charlie.id), 'a paused lead was reported as stalled')
})
