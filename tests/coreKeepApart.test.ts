// Keeping side-by-side leads apart: the touches warning, `after`, and the overlap watch.
// The real core with a stand-in session host; everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

type Queued = { id: string; after?: string; touches?: string[]; worktree?: string }

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-apart-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  mkdirSync(join(mapDir, 'Projects'), { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted: Record<string, unknown> = {}
  for (const name of ['Demo', 'Two']) {
    const dir = join(root, name.toLowerCase())
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), 'x')
    for (const args of [['init', '-b', 'main'], ['add', 'README.md'], ['commit', '-m', 'first']])
      execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
    trusted[dir.replace(/\\/g, '/')] = { hasTrustDialogAccepted: true }
    writeFileSync(join(mapDir, 'Projects', `${name}.md`), `---\nfolder: '${dir}'\n---\n\n# ${name}\n`)
  }
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: trusted }))

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const sessions = new Map<string, SessionSpec>()
  const create: typeof createHost = (deps) => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id) => sessions.has(id),
    stop: async (id) => {
      if (sessions.delete(id)) deps?.onExit?.(id, 0, { requested: true, tail: '' })
    },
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
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
    if (!client.transport) await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
    return r.content[0].text
  }
  const start = (project: string, extra: Record<string, unknown> = {}) =>
    call('start_lead', { project, goal: `Work on ${project} ${extra.worktree ?? ''}.`, model: 'sonnet', estimate_minutes: 600, estimate_tokens: 5_000_000, ...extra })
  const queued = (): Queued[] => (existsSync(join(dataDir, 'queue.json')) ? (JSON.parse(readFileSync(join(dataDir, 'queue.json'), 'utf8')) as { items: Queued[] }).items : [])
  const overlaps = (): { lead: string; other: string; files: string[] }[] => {
    const file = join(dataDir, 'events.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'overlap')
  }
  const until = async (done: () => boolean, ms = 10_000): Promise<void> => {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50))
  }
  const minutes = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(60_000)
      await new Promise((r) => setImmediate(r))
    }
  }
  return { root, sessions, start, call, queued, overlaps, until, minutes }
}

test('a touches overlap warns with the paths and the other lead, and the start proceeds', { timeout: 90_000 }, async (t) => {
  const { sessions, start } = await setup(t)
  const first = await start('Demo', { touches: ['src/main/'] })
  assert.doesNotMatch(first, /Warning/)
  const other = await start('Two', { touches: ['src/main/core.ts'] })
  assert.doesNotMatch(other, /Warning/)
  const second = await start('Demo', { worktree: 'a', touches: ['src/main/core.ts'] })
  assert.match(second, /^Started lead lead-demo--a/)
  assert.match(second, /Warning: .*lead-demo \(src\/main\/core\.ts/)
  assert.equal(sessions.has('lead-demo--a'), true)
})

test('after: refused for an unknown lead, otherwise queued with its options until that task is closed', { timeout: 90_000 }, async (t) => {
  const { sessions, start, call, queued, until, minutes } = await setup(t)
  const unknown = await start('Demo', { after: 'lead-nobody' })
  assert.match(unknown, /no lead lead-nobody/i)
  assert.equal(queued().length, 0)

  await start('Demo', { touches: ['src/a.ts'] })
  const held = await start('Demo', { worktree: 'a', after: 'lead-demo', touches: ['src/a.ts'] })
  assert.match(held, /queued it as s1/)
  assert.deepEqual(queued().map((q) => [q.after, q.worktree, q.touches]), [['lead-demo', 'a', ['src/a.ts']]])
  await minutes(2)
  assert.equal(sessions.has('lead-demo--a'), false)
  assert.equal(queued().length, 1)

  await call('close_task', { id: 'lead-demo', outcome: 'done', why: 'test' })
  await minutes(1)
  await until(() => sessions.has('lead-demo--a') && !queued().length)
  assert.equal(sessions.has('lead-demo--a'), true)
  assert.equal(queued().length, 0)
  // Its touches came through the queue. (The other lead is stopped first: two per project.)
  await call('stop_lead', { id: 'lead-demo', why: 'test' })
  assert.match(await start('Demo', { worktree: 'b', touches: ['src/a.ts'] }), /lead-demo--a \(src\/a\.ts\)/)
})

test('after the same lead id waits until that lead has ended', { timeout: 90_000 }, async (t) => {
  const { sessions, start, call, queued, until, minutes } = await setup(t)
  await start('Demo')
  assert.match(await start('Demo', { after: 'lead-demo' }), /queued it as s1/)
  await call('close_task', { id: 'lead-demo', outcome: 'done', why: 'test' })
  await minutes(2)
  assert.equal(queued().length, 1)
  await call('stop_lead', { id: 'lead-demo', why: 'test' })
  await minutes(1)
  await until(() => sessions.has('lead-demo') && !queued().length)
  assert.equal(sessions.has('lead-demo'), true)
  assert.equal(queued().length, 0)
})

test('a main-checkout lead and a worktree lead are compared; a merged branch commit alone does not count', { timeout: 90_000 }, async (t) => {
  const { root, start, overlaps, until, minutes } = await setup(t)
  const demo = join(root, 'demo')
  const git = (...args: string[]): void => void execFileSync('git', ['-C', demo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
  // Already untracked when the main lead started: not its change.
  writeFileSync(join(demo, 'before.txt'), 'user')
  await start('Demo')
  await start('Demo', { worktree: 'a' })
  // The main lead's baseline is read in the background.
  await new Promise((r) => setTimeout(r, 2000))
  // Committed on a side branch and merged into main since the task began: not the main lead's own change.
  git('checkout', '-b', 'side')
  writeFileSync(join(demo, 'merged.txt'), 'side')
  git('add', 'merged.txt')
  git('commit', '-m', 'side')
  git('checkout', 'main')
  git('merge', '--no-ff', '-m', 'merge side', 'side')
  // The main lead commits one file itself and leaves another untracked.
  writeFileSync(join(demo, 'committed.txt'), 'main')
  git('add', 'committed.txt')
  git('commit', '-m', 'own')
  writeFileSync(join(demo, 'shared.txt'), 'main')
  for (const file of ['before.txt', 'merged.txt', 'committed.txt', 'shared.txt']) writeFileSync(join(demo, '.claude', 'worktrees', 'a', file), 'a')
  await minutes(1)
  await until(() => overlaps().length > 0)
  assert.deepEqual(overlaps().map((e) => [e.lead, e.other, e.files]), [['lead-demo', 'lead-demo--a', ['committed.txt', 'shared.txt']]])
  await minutes(5)
  await new Promise((r) => setTimeout(r, 2000))
  assert.equal(overlaps().length, 1)
})

test('the watch raises one overlap event per pair per file set',{ timeout: 90_000 }, async (t) => {
  const { root, start, overlaps, until, minutes } = await setup(t)
  await start('Demo', { worktree: 'a' })
  await start('Demo', { worktree: 'b' })
  const write = (file: string): void => {
    for (const wt of ['a', 'b']) writeFileSync(join(root, 'demo', '.claude', 'worktrees', wt, file), wt)
  }
  write('shared.txt')
  // Each lead's own progress note is not an overlap.
  for (const wt of ['a', 'b']) mkdirSync(join(root, 'demo', '.claude', 'worktrees', wt, 'docs'), { recursive: true })
  write(join('docs', 'progress.md'))
  await minutes(1)
  await until(() => overlaps().length > 0)
  assert.deepEqual(overlaps().map((e) => [e.lead, e.other, e.files]), [['lead-demo--a', 'lead-demo--b', ['shared.txt']]])
  await minutes(5)
  await new Promise((r) => setTimeout(r, 2000))
  assert.equal(overlaps().length, 1)
  write('second.txt')
  await minutes(5)
  await until(() => overlaps().length > 1)
  assert.equal(overlaps().length, 2)
})
