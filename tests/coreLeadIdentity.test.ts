// Two leads on one project (the main checkout and a worktree) are told apart by id and cwd, never by project name.
// The real core with a stand-in session host; everything it reads or writes is in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { findTask } from '../src/main/debrief.ts'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { leadSrc } from '../src/main/ledger.ts'
import { defaultProfile } from '../src/main/profile.ts'

test('the ledger source of a lead is lead:<project>, and lead:<project>/<wt> for a worktree lead', () => {
  assert.equal(leadSrc('lead-demo'), 'lead:demo')
  assert.equal(leadSrc('lead-my-app'), 'lead:my-app')
  assert.equal(leadSrc('lead-demo--a'), 'lead:demo/a')
  assert.equal(leadSrc('lead-my-app--fix-x'), 'lead:my-app/fix-x')
  // An old row's source still finds its task, by the lead id or the old name.
  const span = (src: string, t0: number) => ({ src, t0, start: { taskId: `t${t0}` } }) as never
  assert.equal(findTask([span('lead:demo', 1), span('lead:demo/a', 2)], 'lead-demo--a')?.t0, 2)
  assert.equal(findTask([span('lead:demo', 1), span('lead:demo/a', 2)], 'lead-demo')?.t0, 1)
  assert.equal(findTask([span('lead:demo', 1), span('lead:demo/a', 2)], 'demo')?.t0, 1)
})

test('stop and progress pick the lead by id or cwd when two leads share a project', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-identity-'))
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
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [projectDir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)
  writeFileSync(join(projectDir, 'docs', 'progress.md'), 'NOTE-MAIN')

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

  const est = { minutes: 600, tokens: 5_000_000 }
  const main = await core.startLead('Demo', 'Main goal.', 'sonnet', est)
  assert.ok(!('error' in main), JSON.stringify(main))
  // The internal worktree argument stands in for slice 4: the second lead of the project, in its own folder.
  const second = await core.startLead('Demo', 'Worktree goal.', 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, 'a')
  assert.ok(!('error' in second), JSON.stringify(second))
  // The worktree exists only now, so its note is written after the start.
  mkdirSync(join(wtDir, 'docs'), { recursive: true })
  writeFileSync(join(wtDir, 'docs', 'progress.md'), 'NOTE-WORKTREE')
  assert.equal(main.id, 'lead-demo')
  assert.equal(second.id, 'lead-demo--a')
  assert.equal(sessions.get('lead-demo')?.cwd, projectDir)
  assert.equal(sessions.get('lead-demo--a')?.cwd, wtDir)
  assert.equal(core.projectOf('lead-demo--a'), 'Demo')

  // Each lead's panel reads the note in its own cwd; the Director's progress read lists both under their ids.
  const progress = core.progress('Demo')
  assert.match(progress, /NOTE-MAIN/)
  assert.match(progress, /## lead-demo--a \(worktree a\)\n[\s\S]*NOTE-WORKTREE/)
  assert.equal(progress.split('NOTE-MAIN').length, 2)

  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))

  // Stopping the worktree lead by id leaves the main-checkout lead of the same project running.
  await client.callTool({ name: 'stop_lead', arguments: { id: 'lead-demo--a', why: 'test' } })
  assert.equal(sessions.has('lead-demo--a'), false)
  assert.equal(sessions.has('lead-demo'), true)
})
