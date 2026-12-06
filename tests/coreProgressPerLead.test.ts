// One progress note per lead: a Director with two leads on one project reads each lead's own note,
// and an approval or a report of the worktree lead is keyed to that lead's id.
// The real core with a stand-in session host; everything it reads or writes is in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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

const EST = { minutes: 600, tokens: 5_000_000 }

async function setup(t: import('node:test').TestContext, timers: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-perlead-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  const wtDir = join(projectDir, '.claude', 'worktrees', 'a')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), join(projectDir, 'docs')]) mkdirSync(d, { recursive: true })
  // A git repo with a main commit: the start makes the worktree from there.
  writeFileSync(join(projectDir, 'README.md'), 'x')
  for (const args of [['init', '-b', 'main'], ['add', 'README.md'], ['commit', '-m', 'first']])
    execFileSync('git', ['-C', projectDir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [projectDir, wtDir].map((d) => d.replace(/\\/g, '/'))
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted.map((d) => [d, { hasTrustDialogAccepted: true }])) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  if (timers) t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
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
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
  return { root, dataDir, projectDir, wtDir, core, sessions, sent, call }
}

/** The worktree argument stands in for slice 4: the second lead of the project, in its own folder. */
async function twoLeads(core: Awaited<ReturnType<typeof setup>>['core'], wtDir: string) {
  const main = await core.startLead('Demo', 'Main goal.', 'sonnet', EST)
  assert.ok(!('error' in main), JSON.stringify(main))
  const second = await core.startLead('Demo', 'Worktree goal.', 'sonnet', EST, undefined, undefined, undefined, undefined, undefined, undefined, 'a')
  assert.ok(!('error' in second), JSON.stringify(second))
  assert.equal(main.id, 'lead-demo')
  assert.equal(second.id, 'lead-demo--a')
  // The worktree exists only now, so its note is written after the start.
  mkdirSync(join(wtDir, 'docs'), { recursive: true })
  writeFileSync(join(wtDir, 'docs', 'progress.md'), 'NOTE-WORKTREE')
  return { main: main.id, second: second.id }
}

const reply = (r: object): string => JSON.stringify(r)

test('read_progress reads each lead from its own cwd', { timeout: 60_000 }, async (t) => {
  const { projectDir, wtDir, core, call } = await setup(t, false)
  writeFileSync(join(projectDir, 'docs', 'progress.md'), 'NOTE-MAIN')

  // No lead running: the map note and the project's own progress file, as before.
  const none = core.progress('Demo')
  assert.match(none, /NOTE-MAIN/)
  assert.doesNotMatch(none, /NOTE-WORKTREE|## lead-/)

  const { main, second } = await twoLeads(core, wtDir)

  // A lead id: that lead's note only.
  const m = core.progress('Demo', main)
  assert.match(m, /NOTE-MAIN/)
  assert.doesNotMatch(m, /NOTE-WORKTREE/)
  const w = core.progress('Demo', second)
  assert.match(w, /NOTE-WORKTREE/)
  assert.doesNotMatch(w, /NOTE-MAIN/)
  assert.match(w, /Map note|# Demo/)

  // The same through the Director's tool.
  const viaTool = reply(await call('read_progress', { project: 'Demo', lead: second }))
  assert.match(viaTool, /NOTE-WORKTREE/)
  assert.doesNotMatch(viaTool, /NOTE-MAIN/)

  // A project name alone: each lead's note under its own heading, the main one with the map note.
  const all = reply(await call('read_progress', { project: 'Demo' }))
  assert.match(all, /NOTE-MAIN/)
  assert.match(all, /## lead-demo--a \(worktree a\)\\n[\s\S]*NOTE-WORKTREE/)
  assert.equal(all.split('NOTE-MAIN').length, 2)

  // An id that is not a running lead of the project says so.
  assert.match(core.progress('Demo', 'lead-nobody'), /lead-nobody is not a running lead of Demo/)
  assert.match(core.progress('Demo', 'director'), /not a running lead of Demo/)
})

test('an approval and a report of the worktree lead carry its id', { timeout: 60_000 }, async (t) => {
  const { root, dataDir, projectDir, wtDir, core, sent, call } = await setup(t, true)
  const advance = async (ms: number): Promise<void> => {
    for (let done = 0; done < ms; done += 500) {
      t.mock.timers.tick(500)
      await new Promise((r) => setImmediate(r))
    }
  }
  writeFileSync(join(projectDir, 'docs', 'progress.md'), 'NOTE-MAIN')
  type Line = { kind: string; lead: string; project: string; taskId: string | null; item?: string; keys?: string[] }
  const lines = (kind: string): Line[] => readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line).filter((l) => l.kind === kind)

  const { main, second } = await twoLeads(core, wtDir)
  const approvals = join(dataDir, 'approvals.json')

  /** A lead past its first prompt, with a hook to report its turn ends. */
  async function take(id: string, session: string, cwd: string) {
    const transcript = join(root, `${id}.jsonl`)
    writeFileSync(transcript, '')
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
    const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
    const hook = async (body: object): Promise<void> => {
      const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: session, transcript_path: transcript, ...body }) })
      assert.equal(r.status, 204)
    }
    const write = (record: object): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
    await advance(1000)
    await hook({ hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    const goal = sent.find((s) => s.id === id)!.text
    write({ type: 'user', message: { content: goal } })
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
    await advance(6000)
    return { hook, write, cwd, session }
  }
  const a = await take(main, 's-main', projectDir)
  const b = await take(second, 's-wt', wtDir)

  // A refusal the worktree lead met in its own folder, and the approval asked for it.
  const event = { tool_name: 'Bash', tool_input: { command: 'git push origin wt-branch' }, cwd: b.cwd, session_id: b.session }
  const d = decide(event, approvals, join(dataDir, 'rules.json'))
  assert.equal(d.allow, false)
  appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify(refusalRecord(event, d, second)) + '\n')
  await advance(6000)
  const state = { settled: false }
  const pending = call('ask_user', { question: 'May it?', approval_key: d.key as string }).finally(() => (state.settled = true))
  while (!state.settled) {
    t.mock.timers.tick(1)
    await new Promise((r) => setImmediate(r))
  }
  await pending
  const asked = lines('approval-asked')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].lead, second)
  assert.equal(asked[0].project, 'Demo')
  assert.deepEqual(asked[0].keys, [d.key])

  // The worktree lead's turn ends with a reply: the report joins to its id, and the main lead has none.
  b.write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done in the worktree.' }] } })
  await b.hook({ hook_event_name: 'Stop' })
  await advance(8000)
  const reports = lines('report')
  assert.ok(reports.length > 0, 'a turn end files a report')
  assert.ok(reports.every((r) => r.lead === second && r.project === 'Demo'), JSON.stringify(reports))
  assert.ok(!reports.some((r) => r.lead === main))
  assert.equal(a.session, 's-main')
})
