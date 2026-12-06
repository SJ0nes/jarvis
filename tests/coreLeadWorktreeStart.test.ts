// start_lead's worktree: the worktree is made at start (not when queued), the lead gets its id, cwd, branch, name and a first-step line.
// The real core with a stand-in session host; everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'
import { readProjects } from '../src/main/projects.ts'

const est = { minutes: 600, tokens: 5_000_000 }
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function setup(t: TestContext, extra: Partial<Profile> = {}, setupLine?: string, logs?: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-wtstart-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const dir = join(root, 'demo')
  mkdirSync(join(mapDir, 'Projects'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(dir, 'README.md'), 'x')
  git(dir, 'init', '-b', 'main')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'first')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${dir}'\n${setupLine ? `setup: ${setupLine}\n` : ''}---\n\n# Demo\n`)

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
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', ...extra }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: create }, (e) => {
    if (logs && e.kind === 'log') logs.push(e.text)
  })
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  const start = (goal: string, worktree?: string) =>
    core.startLead('Demo', goal, 'sonnet', est, undefined, undefined, undefined, undefined, undefined, undefined, worktree)
  /** What was typed to a lead as its first message. */
  const firstMessage = (id: string): string => {
    const rows = readFileSync(join(dataDir, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { to: string; text: string })
    return rows.find((r) => r.to === id)?.text ?? ''
  }
  return { dir, mapDir, dataDir, sessions, start, firstMessage }
}

test('a start with a worktree makes it and the lead gets its id, cwd, branch, name and the setup line', { timeout: 60_000 }, async (t) => {
  const { dir, sessions, start, firstMessage } = await setup(t, {}, 'npm ci')
  const r = await start('Do the thing.', 'b')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(r.id, 'lead-demo--b')
  const wt = join(dir, '.claude', 'worktrees', 'b')
  const spec = sessions.get('lead-demo--b')
  assert.equal(spec?.cwd, wt)
  assert.equal(spec?.name, 'Demo lead (b)')
  assert.ok(existsSync(wt))
  assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'jarvis/b')
  const msg = firstMessage('lead-demo--b')
  assert.ok(msg.startsWith("First step: run the project's setup command `npm ci` in your folder; it is a heavy run and goes through the test queue.\n"), msg)
  assert.match(msg, /Goal from Jarvis: Do the thing\./)
})

test('without a setup line the first message says to install what the checks need', { timeout: 60_000 }, async (t) => {
  const { start, firstMessage } = await setup(t)
  const r = await start('Do the thing.', 'b')
  assert.ok(!('error' in r), JSON.stringify(r))
  const msg = firstMessage('lead-demo--b')
  assert.ok(msg.startsWith('This is a fresh git worktree with no installed dependencies and the project map gives no setup command: install what the checks need first.\n'), msg)
})

test('a start with no worktree is unchanged: project folder, plain name, no setup line', { timeout: 60_000 }, async (t) => {
  const { dir, sessions, start, firstMessage } = await setup(t, {}, 'npm ci')
  const r = await start('Do the thing.')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(r.id, 'lead-demo')
  assert.equal(sessions.get('lead-demo')?.cwd, dir)
  assert.equal(sessions.get('lead-demo')?.name, 'Demo lead')
  const msg = firstMessage('lead-demo')
  assert.ok(msg.startsWith('Goal from Jarvis: Do the thing.'), msg)
  assert.doesNotMatch(msg, /setup command|fresh git worktree/)
  assert.equal(existsSync(join(dir, '.claude', 'worktrees')), false)
})

test('a start queued by a lead limit makes no worktree', { timeout: 60_000 }, async (t) => {
  const { dir, start } = await setup(t, { leadsPerProject: 1 })
  const first = await start('Main goal.')
  assert.ok(!('error' in first), JSON.stringify(first))
  const second = await start('Second goal.', 'b')
  assert.ok('error' in second)
  assert.ok(second.queued)
  assert.equal(existsSync(join(dir, '.claude', 'worktrees', 'b')), false)
  assert.equal(git(dir, 'branch', '--list', 'jarvis/b'), '')
})

test('an ensureWorktree error, a dirty existing worktree, is the start error', { timeout: 60_000 }, async (t) => {
  const { dir, sessions, start } = await setup(t)
  const first = await start('Goal.', 'b')
  assert.ok(!('error' in first), JSON.stringify(first))
  sessions.clear()
  writeFileSync(join(dir, '.claude', 'worktrees', 'b', 'dirty.txt'), 'x')
  const again = await start('Goal again.', 'b')
  assert.ok('error' in again)
  assert.match(again.error, /uncommitted changes/)
  assert.equal(sessions.has('lead-demo--b'), false)
})

test('a worktree name with no letters or digits is refused before anything is made', { timeout: 60_000 }, async (t) => {
  const { dir, sessions, start } = await setup(t)
  const r = await start('Goal.', '---')
  assert.ok('error' in r)
  assert.match(r.error, /no letters or digits/)
  assert.equal(sessions.size, 0)
  assert.equal(existsSync(join(dir, '.claude', 'worktrees')), false)
})

test('two starts together with the same worktree name: one starts, the other is refused', { timeout: 60_000 }, async (t) => {
  const { sessions, start } = await setup(t)
  const rs = await Promise.all([start('Goal one.', 'b'), start('Goal two.', 'b')])
  assert.equal(rs.filter((r) => !('error' in r)).length, 1, JSON.stringify(rs))
  const refused = rs.find((r) => 'error' in r)
  assert.match(refused?.error ?? '', /already running or starting/)
  assert.equal(sessions.size, 1)
})

test('two starts together over leadsPerProject: one starts, the other queues', { timeout: 60_000 }, async (t) => {
  const { sessions, start } = await setup(t, { leadsPerProject: 1 })
  const rs = await Promise.all([start('Goal one.', 'b'), start('Goal two.', 'c')])
  assert.equal(rs.filter((r) => !('error' in r)).length, 1, JSON.stringify(rs))
  assert.ok(rs.find((r) => 'error' in r)?.queued)
  assert.equal(sessions.size, 1)
})

test('a worktree lead gets a ticket file, git-excluded, and the worktree paragraph; its events carry worktree and branch', { timeout: 60_000 }, async (t) => {
  const { dir, dataDir, start, firstMessage } = await setup(t)
  const r = await start('Do the thing. Done when the docs build. Checks: npm test.', 'b')
  assert.ok(!('error' in r), JSON.stringify(r))
  const wt = join(dir, '.claude', 'worktrees', 'b')
  const ticket = readFileSync(join(wt, '.jarvis', 'ticket.md'), 'utf8')
  assert.match(ticket, /Do the thing\. Done when the docs build\. Checks: npm test\./)
  assert.match(ticket, /Worktree: b/)
  assert.match(ticket, /Branch: jarvis\/b/)
  assert.match(ticket, /Budget: \d+ minutes and \d+ tokens/)
  assert.match(ticket, /Must not: merge or rebase onto main, push/)
  assert.equal(git(wt, 'status', '--porcelain'), '')
  assert.equal(git(dir, 'check-ignore', '.jarvis/ticket.md'), '.jarvis/ticket.md')
  const msg = firstMessage('lead-demo--b')
  assert.ok(msg.includes('You are in worktree b on branch jarvis/b. Commit there. Do not merge or rebase onto main unless told. Your note is docs/progress.md in this folder. Your task is in .jarvis/ticket.md.'), msg)
  const rows = readFileSync(join(dataDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { lead?: string; worktree?: string; branch?: string })
  const mine = rows.filter((e) => e.lead === 'lead-demo--b')
  assert.ok(mine.length > 0)
  assert.ok(mine.every((e) => e.worktree === 'b' && e.branch === 'jarvis/b'), JSON.stringify(mine))
})

test('a main-checkout lead has no ticket, no worktree paragraph and no worktree fields in its events', { timeout: 60_000 }, async (t) => {
  const { dir, dataDir, start, firstMessage } = await setup(t)
  const r = await start('Do the thing.')
  assert.ok(!('error' in r), JSON.stringify(r))
  assert.equal(existsSync(join(dir, '.jarvis')), false)
  assert.doesNotMatch(firstMessage('lead-demo'), /You are in worktree|ticket\.md/)
  const rows = readFileSync(join(dataDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { lead?: string; worktree?: string; branch?: string })
  const mine = rows.filter((e) => e.lead === 'lead-demo')
  assert.ok(mine.length > 0)
  assert.ok(mine.every((e) => e.worktree === undefined && e.branch === undefined))
})

/** The ticket of lead `b` after a retask, with the stand-in host and a client for the Director's retask tool. */
async function retaskB(t: TestContext, setupFn: (dir: string, wt: string, root: string) => void) {
  const logs: string[] = []
  const s = await setup(t, {}, undefined, logs)
  const r = await s.start('First goal.', 'b')
  assert.ok(!('error' in r), JSON.stringify(r))
  const wt = join(s.dir, '.claude', 'worktrees', 'b')
  const root = join(s.dir, '..')
  setupFn(s.dir, wt, root)
  const mcp = JSON.parse(readFileSync(join(s.dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  const client = new Client({ name: 'test', version: '1' })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const out = await client.callTool({ name: 'retask', arguments: { id: r.id, goal: 'Second goal.', estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })
  assert.ok(!('isError' in out && out.isError), JSON.stringify(out))
  return { wt, root, logs }
}

test('a retask rewrites the ticket with the new goal', { timeout: 60_000 }, async (t) => {
  const { wt } = await retaskB(t, () => {})
  const ticket = readFileSync(join(wt, '.jarvis', 'ticket.md'), 'utf8')
  assert.match(ticket, /Second goal\./)
  assert.doesNotMatch(ticket, /First goal\./)
})

test('a junction at .jarvis pointing outside the worktree: nothing is written or removed outside, and the failure is logged', { timeout: 60_000 }, async (t) => {
  let outside = ''
  const { wt, logs } = await retaskB(t, (_dir, folder, root) => {
    outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'ticket.md'), 'keep me')
    rmSync(join(folder, '.jarvis'), { recursive: true, force: true })
    symlinkSync(outside, join(folder, '.jarvis'), 'junction')
  })
  assert.equal(readFileSync(join(outside, 'ticket.md'), 'utf8'), 'keep me')
  assert.deepEqual(readdirSync(outside), ['ticket.md'])
  assert.ok(logs.some((l) => /no ticket written|Could not write the ticket/.test(l)), JSON.stringify(logs))
  assert.ok(lstatSync(join(wt, '.jarvis')).isSymbolicLink())
})

test('a link at ticket.md is replaced by a plain file and its target is untouched', { timeout: 60_000 }, async (t) => {
  let target = ''
  const { wt } = await retaskB(t, (_dir, folder, root) => {
    target = join(root, 'linked')
    mkdirSync(target)
    writeFileSync(join(target, 'sentinel.txt'), 'keep me')
    rmSync(join(folder, '.jarvis', 'ticket.md'))
    symlinkSync(target, join(folder, '.jarvis', 'ticket.md'), 'junction')
  })
  const st = lstatSync(join(wt, '.jarvis', 'ticket.md'))
  assert.ok(st.isFile() && !st.isSymbolicLink())
  assert.match(readFileSync(join(wt, '.jarvis', 'ticket.md'), 'utf8'), /Second goal\./)
  assert.deepEqual(readdirSync(target), ['sentinel.txt'])
  assert.equal(readFileSync(join(target, 'sentinel.txt'), 'utf8'), 'keep me')
})

test('the first message leaves out the ticket when the write failed', { timeout: 60_000 }, async (t) => {
  const logs: string[] = []
  const { dir, start, firstMessage } = await setup(t, {}, undefined, logs)
  // A tracked file named .jarvis is in the new worktree, so the folder cannot be made.
  writeFileSync(join(dir, '.jarvis'), 'x')
  git(dir, 'add', '.jarvis')
  git(dir, 'commit', '-m', 'blocker')
  const r = await start('Do the thing.', 'b')
  assert.ok(!('error' in r), JSON.stringify(r))
  const msg = firstMessage('lead-demo--b')
  assert.ok(msg.includes('You are in worktree b on branch jarvis/b.'), msg)
  assert.doesNotMatch(msg, /ticket\.md/)
  assert.ok(logs.some((l) => /no ticket written|Could not write the ticket/.test(l)), JSON.stringify(logs))
})

test('projects.ts reads the setup line of a map note', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-setup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'Projects'), { recursive: true })
  writeFileSync(join(root, 'Projects', 'With.md'), "---\nfolder: 'C:/x'\nsetup: 'npm ci'\n---\n\n# With\n")
  writeFileSync(join(root, 'Projects', 'Without.md'), "---\nfolder: 'C:/y'\n---\n\n# Without\n")
  const by = Object.fromEntries(readProjects(root).map((p) => [p.name, p.setup]))
  assert.equal(by.With, 'npm ci')
  assert.equal(by.Without, undefined)
})
