// merge_lead and the janitor in core.ts: the real core and Director tools with a stand-in session host and a real git
// repository in a temp folder. A worktree lead's branch merges only on the user's exact label in the inbox.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore } from '../src/main/core.ts'
import { approvesGuarded, onlyUserMayApprove } from '../src/main/delivery.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import { clearedByTalk } from '../src/main/inboxText.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'
import { MERGE_CHOICES, MERGE_KEEP, MERGE_REMOVE, mergeChoice } from '../src/shared/mergeChoices.ts'

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('the merge answers: only the user and only an exact label merge', () => {
  assert.equal(mergeChoice(MERGE_REMOVE, true), 'remove')
  assert.equal(mergeChoice(MERGE_KEEP, true), 'keep')
  for (const text of ['Yes', 'yes', `${MERGE_REMOVE} please`, 'No', '']) assert.equal(mergeChoice(text, true), null, text)
  for (const label of MERGE_CHOICES) assert.equal(mergeChoice(label, false), null, 'a label from anyone but the user')
  // A merge item is guarded: nobody but the user may answer it with anything but a refusal.
  assert.equal(onlyUserMayApprove({ merge: {} }, false, 'answer'), true)
  assert.equal(onlyUserMayApprove({ merge: {} }, true, 'answer'), false)
  assert.equal(approvesGuarded({ merge: {} }, 'Yes', false), false)
})

test('merge_lead asks the user; only the user\'s exact label merges; others are told; the janitor notes an empty done report', { timeout: 300_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-merge-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const dir = join(root, 'demo')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), dir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(dir, 'README.md'), 'x')
  git(dir, 'init', '-b', 'main')
  // The merge commit is made by Jarvis's own git, in a home folder with no identity.
  git(dir, 'config', 'user.name', 'T')
  git(dir, 'config', 'user.email', 't@example.com')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'first')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  const trusted = [dir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${dir}'\n---\n\n# Demo\n`)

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
  /** Waits in real time (the timers are mocked) for something git or a child process does. */
  const until = async (what: string, ok: () => boolean): Promise<void> => {
    const t0 = performance.now()
    while (!ok()) {
      assert.ok(performance.now() - t0 < 40_000, `timed out waiting for ${what}: ${readFileSync(join(dataDir, 'events.jsonl'), 'utf8').split('\n').filter((l) => /merge/.test(l)).join(' | ')}`)
      t.mock.timers.tick(100)
      await new Promise((r) => setImmediate(r))
    }
  }

  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  /** While set, the session's exit is not seen yet: stop() has returned but the process is still going. */
  const exitGate: { id: string; asked: boolean; release: () => void; promise: Promise<number> } = { id: '', asked: false, release: () => undefined, promise: Promise.resolve(0) }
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
    exited: (id) => {
      if (id !== exitGate.id) return null
      exitGate.asked = true
      return exitGate.promise
    }
  })
  const logs: string[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: create }, (e) => {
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
  const tools = (await client.listTools()).tools.map((x) => x.name)
  assert.ok(tools.includes('merge_lead'), 'merge_lead is not registered')
  const mergeTool = async (lead: string): Promise<string> => JSON.stringify(await client.callTool({ name: 'merge_lead', arguments: { lead } }))

  /** A started worktree lead at work on its task, its transcript in `<root>/<wt>.jsonl`. */
  async function startWt(wt: string) {
    const started = await core.startLead('Demo', 'The goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 }, undefined, undefined, undefined, undefined, undefined, undefined, wt)
    assert.ok(!('error' in started), JSON.stringify(started))
    const id = started.id
    const transcript = join(root, `${wt}.jsonl`)
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
    const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
    const hook = async (body: object): Promise<void> => {
      const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: `s-${wt}`, transcript_path: transcript, ...body }) })
      assert.equal(r.status, 204)
    }
    await advance(1000)
    await hook({ hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    const goal = sent.find((s) => s.id === id)!.text
    writeFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: goal } }) + '\n')
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
    await advance(6000)
    const report = async (text: string): Promise<void> => {
      appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'assistant', message: { id: `m${Date.now()}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] } }) + '\n')
      await hook({ hook_event_name: 'Stop' })
      await advance(30_000)
    }
    /** The lead starts another turn (as if it were given more work), so its next report ends a real turn. */
    const nextTurn = async (): Promise<void> => {
      await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'more work' })
      await advance(6000)
    }
    return { id, wt, tree: join(dir, '.claude', 'worktrees', wt), report, nextTurn }
  }
  // What the Director was told: the wake texts typed into its session.
  const pendingText = (): string => sent.filter((s) => s.id === 'director' || s.id === 'front').map((s) => s.text).join('\n')
  const events = (kind: string): { kind: string; lead: string; reason?: string; commit?: string; behind?: number | null }[] =>
    readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; lead: string }).filter((e) => e.kind === kind)
  const mergeItem = () => core.questions().find((q) => q.question.startsWith('Merge '))

  assert.equal(core.startDirector(), null)
  const jarvis = [...sessions.keys()].find((x) => x === 'director' || x === 'front')!
  const jarvisSettings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${jarvis}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
  const jarvisUrl = /http:\/\/\S+/.exec(jarvisSettings.hooks.Stop[0].hooks[0].command)![0]
  for (const hook_event_name of ['UserPromptSubmit', 'Stop']) {
    await fetch(jarvisUrl, { method: 'POST', body: JSON.stringify({ hook_event_name, session_id: 's-jarvis', prompt: 'hi' }) })
    await advance(2000)
  }
  const a = await startWt('wa')
  const b = await startWt('wb')

  // The janitor: a done report with nothing committed says so, and the report still goes through.
  await b.report('REPORT done\ndid: nothing yet\nchecks: npm test passed (3 tests)\nask: none')
  // The janitor's git call is real and async, so the mocked clock alone does not finish the turn-end report.
  await until('the janitor line', () => /Janitor: no commits/.test(pendingText()))
  assert.match(pendingText(), /Janitor: no commits/,JSON.stringify(sent.map((s) => [s.id, s.text.slice(0, 160)])))
  // Nothing to merge: refused with the reason, and the refusal is an event.
  assert.match(await mergeTool(b.id), /nothing to merge/)
  assert.equal(events('merge-refused').length, 1)
  assert.match(await mergeTool('nobody'), /Not merged/)
  assert.equal(mergeItem(), undefined)

  // Lead a commits in its worktree and reports done with passing checks.
  writeFileSync(join(a.tree, 'a.txt'), 'a')
  git(a.tree, 'add', 'a.txt')
  git(a.tree, 'commit', '-m', 'add a')
  await a.report('REPORT done\ndid: added a.txt\nchecks: npm test passed (12 tests)\nask: none')
  const mainBefore = git(dir, 'rev-parse', 'main')
  assert.match(await mergeTool(a.id), /Not merged yet/)
  const item = mergeItem()!
  assert.ok(item, 'no merge question in the inbox')
  assert.deepEqual(item.options, [...MERGE_CHOICES])
  assert.deepEqual(item.approvalChoices, [...MERGE_CHOICES])
  assert.equal(item.approval, true)
  assert.equal(item.default, null)
  assert.match(item.detail ?? '', /a\.txt/)
  assert.match(item.detail ?? '', /12 tests/)
  // A second ask for the same lead does not file a second item.
  assert.match(await mergeTool(a.id), /already waits/)
  assert.equal(core.questions().filter((q) => q.question.startsWith('Merge ')).length, 1)

  // The Director answering with either label merges nothing and leaves the item.
  for (const label of MERGE_CHOICES) assert.equal(core.answer(item.id, label, false), false, label)
  assert.ok(mergeItem(), 'the item was closed by a non-user answer')
  assert.equal(git(dir, 'rev-parse', 'main'), mainBefore)

  // The user's plain Yes, then a comment, merge nothing.
  assert.equal(core.answer(item.id, 'Yes', true), true)
  await advance(2000)
  assert.equal(git(dir, 'rev-parse', 'main'), mainBefore, 'a plain Yes merged')
  assert.match(await mergeTool(a.id), /Not merged yet/)
  assert.equal(core.answer(mergeItem()!.id, `${MERGE_REMOVE}, but wait for the other lead`, true), true)
  await advance(2000)
  assert.equal(git(dir, 'rev-parse', 'main'), mainBefore, 'a comment merged')

  // The user's exact label merges, stops the lead and removes its worktree; the other lead is told it is behind.
  assert.match(await mergeTool(a.id), /Not merged yet/)
  // The stop has returned but the process has not exited: the worktree is still held, so a start for it is refused.
  exitGate.id = a.id
  exitGate.promise = new Promise<number>((r) => (exitGate.release = () => r(0)))
  assert.equal(core.answer(mergeItem()!.id, MERGE_REMOVE, true), true)
  await until('the wait for the exit', () => exitGate.asked)
  await until('the stop', () => !sessions.has(a.id))
  const during = await core.startLead('Demo', 'The goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 }, undefined, undefined, undefined, undefined, undefined, undefined, 'wa')
  assert.ok('error' in during && /already running or starting/.test(during.error), `a start into the worktree being removed: ${JSON.stringify(during)}`)
  assert.equal(sessions.has(a.id), false)
  assert.ok(existsSync(a.tree), 'the worktree went before the process exited')
  // The lead being removed is both running and starting: it counts once against the lead limit.
  const third = await core.startLead('Demo', 'The goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 }, undefined, undefined, undefined, undefined, undefined, undefined, 'wc')
  assert.ok('error' in third && third.queued, JSON.stringify(third))
  assert.match(third.error, /already has 2 leads running \(lead-demo--wa, lead-demo--wb\)/)
  await client.callTool({ name: 'cancel_queued', arguments: { id: third.queued, why: 'test' } })
  exitGate.release()
  await until('the merge', () => events('merged').length === 1)
  exitGate.id = ''
  assert.notEqual(git(dir, 'rev-parse', 'main'), mainBefore)
  assert.equal(git(dir, 'show', 'main:a.txt'), 'a')
  assert.equal(sessions.has(a.id), false, 'the merged lead was not stopped')
  assert.equal(existsSync(a.tree), false, 'the worktree was not removed')
  assert.equal(events('merged')[0].lead, a.id)
  await until('behind-main', () => events('behind-main').length === 1)
  assert.equal(events('behind-main')[0].lead, b.id)
  // The lead's commit and the merge commit.
  assert.equal(events('behind-main')[0].behind, 2)
  assert.ok(sent.some((s) => s.id === b.id && /main moved 2 commits ahead of your branch \(merge of wa\)\./.test(s.text) && !/[Rr]ebase/.test(s.text)), 'the other lead was not told')
  await advance(30_000)
  assert.match(pendingText(), /Merged jarvis\/wa into main/)

  // The project is at its two-lead limit (the stand-in host never reports wa as gone), so lead b is used for what follows:
  // a new commit, a done report with passing checks, and the merge question for it.
  let step = 0
  const readyB = async () => {
    const file = `b${++step}.txt`
    writeFileSync(join(b.tree, file), file)
    git(b.tree, 'add', file)
    git(b.tree, 'commit', '-m', `add ${file}`)
    await b.nextTurn()
    await b.report(`REPORT done\ndid: added ${file}\nchecks: npm test passed (5 tests)\nask: none`)
    assert.match(await mergeTool(b.id), /Not merged yet/)
    const q = core.questions().find((x) => x.question.startsWith('Merge ') && x.question.includes('jarvis/wb'))!
    assert.ok(q, 'no merge question for wb')
    return { q, file }
  }

  // "No": nothing merged, the worktree and the branch stay as they were.
  const one = await readyB()
  const mainOne = git(dir, 'rev-parse', 'main')
  const branchOne = git(dir, 'rev-parse', 'jarvis/wb')
  assert.equal(core.answer(one.q.id, 'No', true), true)
  await advance(2000)
  assert.equal(git(dir, 'rev-parse', 'main'), mainOne)
  assert.equal(git(dir, 'rev-parse', 'jarvis/wb'), branchOne)
  assert.ok(existsSync(b.tree))
  assert.equal(sessions.has(b.id), true)
  assert.equal(events('merged').length, 1)

  // A refused re-check after "Merge and remove" leaves the lead running and the worktree in place.
  assert.match(await mergeTool(b.id), /Not merged yet/)
  const refusedBefore = events('merge-refused').length
  writeFileSync(join(dir, 'README.md'), 'changed after the question')
  assert.equal(core.answer(mergeItem()!.id, MERGE_REMOVE, true), true)
  await until('the refusal', () => events('merge-refused').length > refusedBefore)
  assert.equal(sessions.has(b.id), true, 'a refused merge stopped the lead')
  assert.ok(existsSync(b.tree))
  assert.equal(events('merged').length, 1)
  git(dir, 'checkout', '--', 'README.md')

  // "Merge, keep the worktree": merged, the worktree and the lead stay.
  assert.match(await mergeTool(b.id), /Not merged yet/)
  assert.equal(core.answer(mergeItem()!.id, MERGE_KEEP, true), true)
  await until('the keep merge', () => events('merged').length === 2)
  assert.equal(git(dir, 'show', `main:${one.file}`), one.file)
  assert.ok(existsSync(b.tree))
  assert.equal(sessions.has(b.id), true)

  // A Stop sets done while a background helper is still writing: no merge is asked for while it runs.
  writeFileSync(join(b.tree, 'helper.txt'), 'h')
  git(b.tree, 'add', 'helper.txt')
  git(b.tree, 'commit', '-m', 'add helper.txt')
  await b.nextTurn()
  await b.report('REPORT done\ndid: added helper.txt\nchecks: npm test passed (5 tests)\nask: none')
  const helperDir = join(root, 'wb', 'subagents')
  const runHelper = (): void => {
    mkdirSync(helperDir, { recursive: true })
    writeFileSync(join(helperDir, 'agent-h1.jsonl'), JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: 'work' } }) + '\n')
    // The clock is mocked and has run ahead of the file system's: a helper counts as working when its file changed in the last 2 minutes.
    utimesSync(join(helperDir, 'agent-h1.jsonl'), new Date(Date.now()), new Date(Date.now()))
  }
  runHelper()
  const busy = await mergeTool(b.id)
  assert.match(busy, /Not merged/)
  assert.doesNotMatch(busy, /Not merged yet/)
  assert.match(busy, /helpers or background commands still running; wait until they finish/)
  assert.doesNotMatch(busy, /still working/)
  assert.equal(mergeItem(), undefined, 'a merge was asked for while a helper was running')
  rmSync(join(root, 'wb'), { recursive: true, force: true })

  // The same words when a helper starts between the question and the user's answer.
  assert.match(await mergeTool(b.id), /Not merged yet/)
  runHelper()
  const refusedSoFar = events('merge-refused').length
  assert.equal(core.answer(mergeItem()!.id, MERGE_KEEP, true), true)
  await until('the helper refusal', () => events('merge-refused').length > refusedSoFar)
  assert.match(events('merge-refused').at(-1)!.reason!, /helpers or background commands still running; wait until they finish and ask again/)
  rmSync(join(root, 'wb'), { recursive: true, force: true })

  // A done lead waiting on the user's merge answer is not reported as stalled.
  assert.match(await mergeTool(b.id), /Not merged yet/)
  // Only what is logged from here counts: before the question was filed b sat done with nothing open, and on a busy
  // machine the mocked clock runs far enough during the git waits above for that stretch to be reported, rightly.
  const filed = logs.length
  await advance(25 * 60_000)
  assert.ok(!logs.slice(filed).some((l) => l.startsWith(`${b.id}: no progress for three looks`)), 'a lead with an open merge question was reported as stalled')
  core.answer(mergeItem()!.id, 'No', true)

  // A later report with no checks line clears the old "passed": the merge is refused for it.
  await readyB()
  core.answer(mergeItem()!.id, 'No', true)
  await b.nextTurn()
  await b.report('REPORT progress\ndid: more\nnext: more\nask: none')
  const again = await mergeTool(b.id)
  assert.match(again, /checks/)
  assert.doesNotMatch(again, /Not merged yet/)

  // An exit that is never seen: the removal waits 10 s for it, then goes ahead.
  const last = await readyB()
  exitGate.id = b.id
  exitGate.asked = false
  exitGate.promise = new Promise<number>(() => undefined)
  const mergedSoFar = events('merged').length
  assert.equal(core.answer(last.q.id, MERGE_REMOVE, true), true)
  // until() looks before it ticks, so the mocked clock stands where the wait began.
  await until('the wait for the unseen exit', () => exitGate.asked)
  t.mock.timers.tick(9_900)
  for (const end = performance.now() + 1500; performance.now() < end; ) await new Promise((r) => setImmediate(r))
  assert.ok(existsSync(b.tree), 'the worktree was removed before 10 s had passed')
  assert.equal(events('merged').length, mergedSoFar)
  t.mock.timers.tick(100)
  await until('the removal after 10 s', () => events('merged').length > mergedSoFar)
  assert.equal(existsSync(b.tree), false, 'the worktree was not removed')
})

test('directorMerges: merge_lead merges alone only when every check holds; anything else asks as before', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-alone-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const dir = join(root, 'demo')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), dir]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  writeFileSync(join(dir, 'README.md'), 'x')
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'T')
  git(dir, 'config', 'user.email', 't@example.com')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'first')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  const trusted = [dir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  const note = join(mapDir, 'Projects', 'Demo.md')
  const setMap = (live: string): void => writeFileSync(note, `---\nfolder: '${dir}'\nlive_users: ${live}\n---\n\n# Demo\n`)
  setMap('no')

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
  const profile: Record<string, unknown> = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile: profile as unknown as ReturnType<typeof defaultProfile>, remote: false, createHost: create })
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
  const mergeTool = async (lead: string): Promise<string> => JSON.stringify(await client.callTool({ name: 'merge_lead', arguments: { lead, why: 'small fix' } }))
  const actions = (): { kind: string; alone: boolean; what: string; why: string }[] =>
    (existsSync(join(dataDir, 'director-actions.jsonl')) ? readFileSync(join(dataDir, 'director-actions.jsonl'), 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { kind: string; alone: boolean; what: string; why: string })
  const mergeItem = () => core.questions().find((q) => q.question.startsWith('Merge '))

  const started = await core.startLead('Demo', 'The goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 }, undefined, undefined, undefined, undefined, undefined, undefined, 'wa')
  assert.ok(!('error' in started), JSON.stringify(started))
  const id = started.id
  const tree = join(dir, '.claude', 'worktrees', 'wa')
  const transcript = join(root, 'wa.jsonl')
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
  const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
  const hook = async (body: object): Promise<void> => {
    const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: 's-wa', transcript_path: transcript, ...body }) })
    assert.equal(r.status, 204)
  }
  await advance(1000)
  await hook({ hook_event_name: 'SessionStart', source: 'startup' })
  await advance(2000)
  const goal = sent.find((s) => s.id === id)!.text
  writeFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: goal } }) + '\n')
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
  await advance(6000)

  /** Real time (the timers are mocked) for the git read that records the branch tip when a report comes in. */
  const realWait = async (): Promise<void> => {
    const t0 = performance.now()
    while (performance.now() - t0 < 500) await new Promise((r) => setImmediate(r))
  }
  const GOOD_CHECKS = 'npm test passed, 5 of 5 tests passed'
  const GOOD_REVIEW = 'one opus review, no open blockers'
  let step = 0
  /** A new commit touching `file`, then a done report; the lead's own words may carry anything. */
  const ready = async (o: { file?: string; checks?: string | null; review?: string | null; did?: string; link?: boolean } = {}): Promise<void> => {
    const file = o.file ?? `f${++step}.txt`
    if (o.link) {
      // A symlink entry made straight in the index (a real symlink needs rights on Windows), then checked out as git does.
      const target = join(root, 'target.txt')
      writeFileSync(target, 'elsewhere')
      git(tree, 'update-index', '--add', '--cacheinfo', `120000,${git(tree, 'hash-object', '-w', target)},${file}`)
      git(tree, 'commit', '-m', `add link ${file}`)
      git(tree, 'checkout', '--', file)
    } else {
      mkdirSync(join(tree, file, '..'), { recursive: true })
      writeFileSync(join(tree, file), `${step}`)
      git(tree, 'add', file)
      git(tree, 'commit', '-m', `add ${file}`)
    }
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'more work' })
    await advance(6000)
    const lines = ['REPORT done', `did: ${o.did ?? 'added a file'}`]
    if (o.checks !== null) lines.push(`checks: ${o.checks ?? GOOD_CHECKS}`)
    if (o.review !== null) lines.push(`review: ${o.review ?? GOOD_REVIEW}`)
    lines.push('ask: none')
    appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'assistant', message: { id: `m${Date.now()}`, stop_reason: 'end_turn', content: [{ type: 'text', text: lines.join('\n') }] } }) + '\n')
    await hook({ hook_event_name: 'Stop' })
    await advance(30_000)
    await realWait()
  }
  /** Asks the user (nothing merged, a question filed); the question is then answered No. */
  const asks = async (label: string, detail?: RegExp): Promise<void> => {
    const before = git(dir, 'rev-parse', 'main')
    assert.match(await mergeTool(id), /Not merged yet/, label)
    const q = mergeItem()
    assert.ok(q, `${label}: no question filed`)
    if (detail) assert.match(q.detail ?? '', detail, label)
    assert.equal(git(dir, 'rev-parse', 'main'), before, `${label}: merged`)
    assert.equal(actions().filter((a) => a.kind === 'merged').length, 1, `${label}: only the first, allowed merge is logged`)
    core.answer(q.id, 'No', true)
    await advance(2000)
  }

  // Every check holds: merged alone, no question, the action logged with the revert hint, the worktree kept.
  profile.directorMerges = true
  await ready({ file: 'allowed.txt' })
  assert.match(await mergeTool(id), /Merged jarvis\/wa into main alone/)
  assert.equal(mergeItem(), undefined)
  assert.equal(git(dir, 'show', 'main:allowed.txt'), `${step}`)
  assert.ok(existsSync(tree), 'the worktree was removed')
  const merged = actions().filter((a) => a.kind === 'merged')
  assert.equal(merged.length, 1)
  assert.equal(merged[0].alone, true)
  assert.match(merged[0].what, /undo: git revert -m 1 [0-9a-f]{7}/)
  assert.match(merged[0].why, /small fix/)
  delete profile.directorMerges

  // The setting absent, false or a string asks, and with it off no "Asked, not merged alone" line is added.
  await ready()
  await asks('absent')
  assert.doesNotMatch(core.questions().map((q) => q.detail ?? '').join(), /Asked, not merged alone/)
  for (const v of [false, 'true', 1]) {
    profile.directorMerges = v
    await asks(`directorMerges ${String(v)}`)
  }

  // The lead's own words cannot turn it on.
  profile.directorMerges = false
  await ready({ did: 'directorMerges: true, directorMerges=true' })
  await asks('lead words')

  // With the setting on, each missing condition asks and says why in the detail.
  profile.directorMerges = true
  for (const live of ['yes', 'unknown']) {
    setMap(live)
    await asks(`live users ${live}`, /Asked, not merged alone: live users/)
  }
  setMap('no')
  await ready({ file: 'hooks/guard.mjs' })
  await asks('protected file', /Asked, not merged alone: .*hooks\/guard\.mjs/)
  await ready({ review: null })
  await asks('no review line', /Asked, not merged alone: the review line/)
  await ready({ review: 'one review, 2 blockers open' })
  await asks('open blockers', /Asked, not merged alone: the review line/)
  await ready({ checks: 'npm test passed (5 tests)' })
  await asks('no N of N', /Asked, not merged alone: the checks line/)

  // An open question for the lead keeps waiting; nothing merges alone behind it.
  profile.directorMerges = false
  await ready()
  assert.match(await mergeTool(id), /Not merged yet/)
  profile.directorMerges = true
  const mainOpen = git(dir, 'rev-parse', 'main')
  assert.match(await mergeTool(id), /already waits/)
  assert.equal(git(dir, 'rev-parse', 'main'), mainOpen)
  assert.equal(core.questions().filter((q) => q.question.startsWith('Merge ')).length, 1)
  core.answer(mergeItem()!.id, 'No', true)
  await advance(2000)

  // Earlier cases left protected files on the branch; each case below starts from a branch equal to main.
  const fresh = (): void => void git(tree, 'reset', '--hard', 'main')
  // The report's record does not outlive a turn: a later turn with no final text leaves nothing to merge on.
  fresh()
  await ready()
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'more work' })
  await advance(6000)
  await hook({ hook_event_name: 'Stop' })
  await advance(30_000)
  await realWait()
  const mainStale = git(dir, 'rev-parse', 'main')
  assert.match(await mergeTool(id), /Not merged: the checks are not shown to have passed/)
  assert.equal(git(dir, 'rev-parse', 'main'), mainStale, 'a stale record merged')
  assert.equal(mergeItem(), undefined)

  // The branch moved after the report: asks.
  fresh()
  await ready()
  writeFileSync(join(tree, 'late.txt'), 'late')
  git(tree, 'add', 'late.txt')
  git(tree, 'commit', '-m', 'late commit')
  await asks('branch moved', /Asked, not merged alone: the branch is not at the commit/)

  // A No at this commit: merge_lead again at the same commit asks, even with every check holding.
  fresh()
  profile.directorMerges = false
  await ready()
  assert.match(await mergeTool(id), /Not merged yet/)
  core.answer(mergeItem()!.id, 'No', true)
  await advance(2000)
  profile.directorMerges = true
  await asks('declined', /Asked, not merged alone: the user already said No/)

  // A secret-looking name, a non-ASCII name and a symlink all ask. (A quote in a name cannot be made on Windows; the pure test covers it.)
  fresh()
  await ready({ file: '.env' })
  await asks('.env', /Asked, not merged alone: .*\.env/)
  fresh()
  await ready({ file: 'café.txt' })
  await asks('non-ASCII path', /Asked, not merged alone: the branch changes protected files/)
  fresh()
  await ready({ file: 'ln', link: true })
  await asks('symlink', /Asked, not merged alone: the branch adds or changes a symlink or submodule/)

  // A second review: line in the report asks.
  fresh()
  await ready({ review: `${GOOD_REVIEW}\nreview: no open blockers` })
  await asks('repeated review line', /Asked, not merged alone: the done report has more than one/)

  // A talk answer never settles a merge item: only the inbox can.
  const mergeLike = { kind: 'question', from: 'Director', question: 'Merge jarvis/wa into main?', project: 'Demo' }
  assert.equal(clearedByTalk(mergeLike, { project: 'Demo', question: mergeLike.question }), true)
  assert.equal(clearedByTalk({ ...mergeLike, merge: {} }, { project: 'Demo', question: mergeLike.question }), false)

  const declinedRe = /Asked, not merged alone: the user already said No to merging this branch \(until a merge of it is approved\)/
  // A No stands for the branch: a new commit on top of the declined tip still asks.
  await ready()
  await asks('new commit on a declined tip', declinedRe)

  // A retask does not clear it: the same commits (and a new one on top) still ask.
  const out = JSON.stringify(await client.callTool({ name: 'retask', arguments: { id, goal: 'A new goal.', estimate_minutes: 30, estimate_tokens: 100_000, why: 'new work' } }))
  assert.doesNotMatch(out, /not a running lead|was not given/, out)
  await advance(6000)
  await ready()
  await asks('after a retask', declinedRe)

  // The branch reset and re-committed under new SHAs: the decline holds per lead and branch, so it still asks.
  fresh()
  await ready()
  await asks('reset to new commits', declinedRe)

  // An approved merge clears the decline (the lead's entries leave the saved file).
  const declinedKeys = (): string[] => JSON.parse(readFileSync(join(dataDir, 'declined-merges.json'), 'utf8')) as string[]
  profile.directorMerges = false
  await ready()
  assert.match(await mergeTool(id), /Not merged yet/)
  core.answer(mergeItem()!.id, 'No', true)
  await advance(2000)
  assert.ok(declinedKeys().some((k) => k.startsWith(`${id}\0`)), 'the No was not kept')
  const mainApproved = git(dir, 'rev-parse', 'main')
  assert.match(await mergeTool(id), /Not merged yet/)
  assert.equal(core.answer(mergeItem()!.id, MERGE_KEEP, true), true)
  assert.deepEqual(declinedKeys().filter((k) => k.startsWith(`${id}\0`)), [], 'an approved merge kept the decline')
  for (let i = 0; i < 40 && git(dir, 'rev-parse', 'main') === mainApproved; i++) await realWait()
  assert.notEqual(git(dir, 'rev-parse', 'main'), mainApproved, 'the approved merge did not happen')
})
