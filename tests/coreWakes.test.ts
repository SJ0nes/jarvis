// Which lead events wake the Director: the real core, its real hook endpoint and Director tools, with a stand-in
// session host (no claude, no PTY) and no notify, so nothing is sent anywhere. Everything it reads or writes is in a
// temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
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
import { actionKey } from '../src/main/waiting.ts'

/** Records what the core would have typed into each session; a stop reports the exit as asked for. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  let refused: RegExp | undefined
  const exit = (id: string): void => {
    if (sessions.delete(id)) onExit?.(id, 0, { requested: true, tail: '' })
  }
  const create: typeof createHost = (deps) => ((onExit = deps?.onExit), {
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push({ id, text })
      return sessions.has(id) && !refused?.test(text)
    },
    stop: async (id) => exit(id),
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  /** From now on, text matching this cannot be typed into a session. */
  const refuse = (what: RegExp): void => void (refused = what)
  return { create, sent, exit, refuse }
}

test('a lead that stays quiet is one alert to the Director, and its nudged helper is not nudged twice', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-quiet-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const dir = join(root, 'demo')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), join(dir, 'docs')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [dir, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${dir}'\n---\n\n# Demo\n`)
  writeFileSync(join(dir, 'docs', 'progress.md'), 'Started.\n')
  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const advance = async (ms: number, step = 500): Promise<void> => {
    for (let done = 0; done < ms; done += step) {
      t.mock.timers.tick(step)
      await new Promise((r) => setImmediate(r))
    }
  }
  const host = standInHost()
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 0] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const logs: string[] = []
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create }, (e) => {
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
  assert.equal(core.startDirector(), null)

  const id = 'lead-demo'
  const transcript = join(root, `${id}.jsonl`)
  const helpers = join(root, id, 'subagents')
  const helper = join(helpers, 'agent-a1.jsonl')
  /** Appends a record, with the file time on the mocked clock. */
  const write = (file: string, record: object): void => {
    appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
    utimesSync(file, Date.now() / 1000, Date.now() / 1000)
  }
  const hook = async (event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, transcript_path: transcript, ...extra }) })
    assert.equal(r.status, 204)
  }
  writeFileSync(transcript, '')
  const started = (await client.callTool({ name: 'start_lead', arguments: { project: 'Demo', goal: 'The Demo goal.', estimate_minutes: 600, estimate_tokens: 5_000_000 } })) as { content: { text: string }[] }
  assert.match(started.content[0].text, /^Started lead/)
  await hook('SessionStart', { source: 'startup' })
  await advance(2000)
  write(transcript, { type: 'user', message: { content: host.sent.filter((s) => s.id === id).at(-1)!.text } })
  await advance(6000)
  await hook('UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  mkdirSync(helpers, { recursive: true })
  writeFileSync(join(helpers, 'agent-a1.meta.json'), JSON.stringify({ description: 'Review' }))
  write(helper, { type: 'user', message: { content: 'Review it.' } })

  let taken = 0
  /** The quiet alerts the Director was given since the last call. */
  const alerts = (): string[] => {
    const all = host.sent.filter((s) => s.id === 'director').map((s) => s.text)
    const fresh = all.slice(taken)
    taken = all.length
    return fresh.flatMap((x) => x.split(/\n| \| /)).filter((x) => /may be hung|has made no progress for|has shown no movement|written nothing for two sweeps|no activity for \d|no progress note for \d/.test(x))
  }
  const toLead = (what: RegExp): number => host.sent.filter((s) => s.id === id && what.test(s.text)).length

  await advance(50 * 60_000, 60_000)
  assert.equal(toLead(/"Review" has added nothing/), 1)
  assert.equal(toLead(/"Review".*has written nothing/), 0, 'the nudged helper was nudged again for the same quiet')
  await advance(40 * 60_000, 60_000)
  assert.ok(toLead(/"Review".*has been running for/) >= 1, 'a long-running helper was no longer reported')
  const first = alerts()
  assert.equal(first.length, 1, first.join('\n'))

  write(transcript, { type: 'assistant', message: { id: 'm1', stop_reason: 'tool_use', content: [{ type: 'text', text: 'Working.' }] } })
  // Its progress note too, so that an old note on a lead that has just written is not in the count.
  utimesSync(join(dir, 'docs', 'progress.md'), Date.now() / 1000, Date.now() / 1000)
  await advance(90 * 60_000, 60_000)
  const second = alerts()
  assert.equal(second.length, 1, second.join('\n'))

  // A new task lapses the telling: still nothing written, and the lead is reported again. /compact cannot be typed
  // here, so the new goal is typed at once, with no compaction record to count as progress.
  const size = readFileSync(transcript, 'utf8').length
  host.refuse(/^\/compact/)
  await client.callTool({ name: 'retask', arguments: { id, goal: 'Another Demo goal.', estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })
  await advance(90 * 60_000, 60_000)
  assert.equal(toLead(/New goal from Jarvis.*Another Demo goal/), 1, 'the new goal was not typed')
  assert.equal(readFileSync(transcript, 'utf8').length, size)
  const third = alerts()
  assert.equal(third.length, 1, third.join('\n'))

  // The idle line and the quiet alerts are one report between them, so from here "Idle:" is counted too.
  const quietOrIdle = (): string[] => {
    const all = host.sent.filter((s) => s.id === 'director').map((s) => s.text)
    const lines = all.slice(taken).flatMap((x) => x.split(/\n| \| /)).filter((x) => x.includes('Idle: '))
    return [...lines, ...alerts()]
  }
  const noted = (): void => utimesSync(join(dir, 'docs', 'progress.md'), Date.now() / 1000, Date.now() / 1000)
  const begin = async (): Promise<void> => {
    await hook('UserPromptSubmit', { prompt: 'go' })
    await advance(500)
  }
  let seq = 1
  const say = (text: string, stop: string): void => write(transcript, { type: 'assistant', message: { id: `m${++seq}`, stop_reason: stop, content: [{ type: 'text', text }] } })

  // Told as quiet first: its turn then ends with nothing more written, and no idle line follows.
  await begin()
  say('Still on it.', 'tool_use')
  noted()
  await advance(40 * 60_000, 60_000)
  const stalled = quietOrIdle()
  assert.equal(stalled.length, 1, stalled.join('\n'))
  assert.doesNotMatch(stalled[0], /Idle: /)
  await hook('Stop')
  await advance(10 * 60_000, 60_000)
  assert.deepEqual(quietOrIdle(), [], 'an idle line followed another alert for the same quiet')
  assert.ok(logs.some((l) => /^Idle: .*lead-demo.*no reason could be read/s.test(l)), 'the unsent idle line was not logged')

  // Idle first: new bytes let it report again, and nothing else follows the idle line.
  await begin()
  say('All done here.', 'end_turn')
  noted()
  await hook('Stop')
  await advance(60 * 60_000, 60_000)
  const done = quietOrIdle()
  assert.equal(done.length, 1, done.join('\n'))
  assert.match(done[0], /Idle: .*says the work is done/)

  // New bytes with no new turn: the quiet after them may be reported again.
  say('One more note.', 'end_turn')
  noted()
  await advance(40 * 60_000, 60_000)
  const again = quietOrIdle()
  assert.equal(again.length, 1, again.join('\n'))
  assert.match(again[0], /has made no progress for/)

  // An idle reason that needs the user is sent even for a quiet already told.
  await begin()
  const input = { command: 'example' }
  appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: id, session: `s-${id}`, tool: 'Bash', input, key: actionKey('Bash', input), at: Date.now(), reason: 'example' }) + '\n')
  await hook('Stop')
  await advance(10 * 60_000, 60_000)
  const needs = quietOrIdle()
  assert.equal(needs.length, 1, needs.join('\n'))
  assert.match(needs[0], /Idle: .*waiting on the guard.*\[needs the user\]/)

  // So is a question: its Stop came only after the quiet alert. On a new task with no helper left to check in on.
  rmSync(helpers, { recursive: true })
  await client.callTool({ name: 'retask', arguments: { id, goal: 'A third Demo goal.', estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test' } })
  await advance(2000)
  write(transcript, { type: 'user', message: { content: host.sent.filter((s) => s.id === id && s.text.includes('A third Demo goal')).at(-1)!.text } })
  await advance(6000)
  await begin()
  say('Which of the two should I use?', 'tool_use')
  noted()
  quietOrIdle()
  // This lead has been retasked twice, so the "stop it" stall advice repeats; it is never deduplicated.
  await advance(40 * 60_000, 60_000)
  const quiet = quietOrIdle()
  assert.ok(quiet.some((x) => /may be hung|has made no progress/.test(x)), quiet.join('\n'))
  assert.ok(!quiet.some((x) => x.includes('Idle: ')), quiet.join('\n'))
  await hook('Stop')
  await advance(10 * 60_000, 60_000)
  const asked = quietOrIdle()
  assert.ok(asked.some((x) => /Idle: .*ended with a question/.test(x)), asked.join('\n'))
})

test('only events that need the Director wake it',{ timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-wakes-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const names = ['Demo', 'Quiet', 'Done', 'Drop', 'Busy', 'Stuck', 'Server', 'Wake', 'Big', 'Flap', 'Esc', 'Hang', 'Deep', 'Pause', 'Helper', 'Idler']
  const dirs = names.map((n) => join(root, n.toLowerCase()))
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...dirs]) mkdirSync(d, { recursive: true })
  // Claude's settings and trust list are read from the home folder; no brief and no post watcher.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [...dirs, repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  names.forEach((n, i) => writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${dirs[i]}'\n---\n\n# ${n}\n`))
  // The sweep calls a lead stalled only when it can read a progress note that has not moved.
  for (const d of dirs) {
    mkdirSync(join(d, 'docs'))
    writeFileSync(join(d, 'docs', 'progress.md'), 'Started.\n')
  }
  // Two reports to approve: a plain approval of one is news that needs no action.
  const report = (id: string): object => ({ id, kind: 'report', from: 'director', question: `Report ${id}.`, options: [], project: 'Demo', urgency: 'soon', default: null, deadline: null, askedAt: Date.now() })
  writeFileSync(join(dataDir, 'inbox.json'), JSON.stringify([report('q901'), report('q902')]))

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

  const host = standInHost()
  const logs: string[] = []
  // No keep-warm: every message to the Director here is an event.
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 0] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create }, (e) => {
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
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text

  const transcriptOf = (id: string): string => join(root, `${id}.jsonl`)
  const write = (id: string, record: object): void => appendFileSync(transcriptOf(id), JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
  /** Posts a Claude Code hook event for a session, as its own hooks would. */
  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, transcript_path: transcriptOf(id), ...extra }) })
    assert.equal(r.status, 204)
  }
  let taken = 0
  /** What was typed into the Director since the last call. */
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
  /** A text record of the lead's, by default the final one of its turn. */
  const say = (id: string, text: string, stop = 'end_turn'): void =>
    write(id, { type: 'assistant', message: { id: `m${++seq}`, stop_reason: stop, content: [{ type: 'text', text }] } })
  const prompted = (id: string): void => write(id, { type: 'user', message: { content: 'go' } })
  /** One turn of a lead, ending with or without a background task; returns what reached the Director for it. */
  const turn = async (id: string, reply: string | null, background: boolean, during?: () => void): Promise<string> => {
    woke()
    await hook(id, 'UserPromptSubmit', { prompt: 'go' })
    await advance(500)
    if (reply) say(id, reply)
    during?.()
    await hook(id, 'Stop', background ? { background_tasks: [{ status: 'running' }] } : {})
    // The turn-end report fires at 1.5 s. A done report then reads git for the janitor in real time, which the mocked
    // clock cannot advance, so the rest of the 8 s is advanced after a short real wait.
    await advance(2000)
    const t0 = process.hrtime.bigint()
    while (process.hrtime.bigint() - t0 < 400_000_000n) await new Promise((r) => setImmediate(r))
    await advance(6000)
    // On a loaded PC git can take far longer, so a done report gets more real time before it counts as not waking.
    const woken = (): boolean => host.sent.filter((s) => s.id === 'director').length > taken
    for (let i = 0; reply?.startsWith('REPORT done') && !woken() && i < 300; i++) {
      const t1 = process.hrtime.bigint()
      while (process.hrtime.bigint() - t1 < 100_000_000n) await new Promise((r) => setImmediate(r))
      await advance(500)
    }
    return woke()
  }

  assert.equal(core.startDirector(), null)

  const demo = await startLead('Demo')
  const finished = /Demo lead \(lead-demo\)/
  // Nothing was ever written: the reply cannot be read, so the event goes.
  assert.match(await turn(demo, null, true), finished)
  const before = logs.length
  assert.equal(await turn(demo, 'The build is running.', true), '', 'woken for background work alone')
  assert.ok(logs.slice(before).some((l) => /Demo lead.*background/.test(l)), 'the suppression was not logged')
  // Only this turn's final text counts. This turn's own is not written yet, after its prompt.
  assert.match(await turn(demo, null, true, () => prompted(demo)), finished, 'an earlier turn was judged')
  assert.match(await turn(demo, null, true, () => say(demo, 'Let me look.', 'tool_use')), finished, 'a line from mid-turn was judged')
  assert.match(
    await turn(demo, null, true, () => {
      say(demo, 'The build is running.')
      write(demo, { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } })
    }),
    finished,
    'text with more of the turn after it was judged'
  )
  assert.equal(await turn(demo, 'The build is running.', true), '')
  // No record of this turn at all: the final text on file is an old one.
  await advance(60_000)
  woke()
  assert.match(await turn(demo, null, true), finished, 'an old final text was judged')
  assert.match(await turn(demo, 'Should I carry on?', true), finished)
  assert.match(await turn(demo, 'I need your approval to continue.', true), finished)
  assert.match(await turn(demo, `${'Filler sentence here. '.repeat(100)}\nI need your approval to continue.\nThe build is running.`, true), finished, 'an ask past the cut was missed')
  // A refused action, as the guard records it (the command itself is only a label here).
  const input = { command: 'example' }
  assert.match(
    await turn(demo, 'The build is running.', true, () =>
      appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: demo, session: `s-${demo}`, tool: 'Bash', input, key: actionKey('Bash', input), at: Date.now(), reason: 'example' }) + '\n')),
    /guard/
  )
  assert.match(await turn(demo, 'All done here.', false), finished)
  // Background work, then it finishes: the turn that ends with none is reported.
  assert.equal(await turn(demo, 'The tests are running.', true), '')
  await hook(demo, 'Stop')
  await advance(8000)
  assert.match(woke(), finished)
  assert.equal(await tool('message_lead', { id: demo, text: 'Carry on.', tell_when_done: true }), `Sent to ${demo}.`)
  write(demo, { type: 'user', message: { content: 'Carry on.' } })
  await advance(6000)
  assert.match(await turn(demo, 'The build is running.', true), finished, 'a tell_when_done turn end was dropped')

  // Idle check: a lead waiting on background work is only logged.
  const quiet = await startLead('Quiet')
  assert.equal(await turn(quiet, 'Waiting for the server.', true), '')
  await advance(200_000)
  assert.doesNotMatch(woke(), /lead-quiet/, 'an idle background lead woke the Director')
  assert.ok(logs.some((l) => /Idle: .*lead-quiet.*background tasks are still running/s.test(l)), 'the idle reason was not logged')

  // The background work ends with no new Stop: the idle check looks again and sends what it finds.
  const drop = await startLead('Drop')
  assert.equal(await turn(drop, 'Waiting for the server.', true), '')
  await advance(200_000)
  assert.doesNotMatch(woke(), /lead-drop/)
  await hook(drop, 'SubagentStop', { background_tasks: [] })
  await advance(70_000)
  assert.match(woke(), /Idle:.*lead-drop/, 'nothing came once the background count dropped')
  assert.equal(logs.filter((l) => /Idle: .*lead-drop.*background tasks are still running/s.test(l)).length, 1, 'the background idle was logged again')

  // Idle for any other reason is still sent.
  const done = await startLead('Done')
  assert.match(await turn(done, 'Committed.', false), /lead-done/)
  await advance(200_000)
  assert.match(woke(), /Idle:.*lead-done/)
  assert.match(await turn(done, 'Should I carry on?', false), /lead-done/)
  await advance(200_000)
  assert.match(woke(), /Idle:.*lead-done/)

  // News needing no action waits for a batch that does, and is not held or wrapped by the topic.
  await advance(10_000)
  woke()
  assert.match(core.decideByUser('q901', 'approve', ''), /I've noted it/)
  await tool('set_topic', { topic: 'Demo' })
  assert.equal(await tool('stop_lead', { id: done, why: 'test' }), `Stopped ${done}.`)
  await advance(20_000)
  assert.equal(woke(), '', 'woken for news needing no action')
  // Demo was asked to be told about, so its event goes alone.
  assert.doesNotMatch(await turn(demo, 'Should I carry on?', false), /\[no action\]|has ended/)
  const batch = await turn(drop, 'Should I carry on?', false)
  // The passive lines are not wrapped for the topic; the event from off it is.
  assert.match(batch, /^\[Jarvis events\] \[no action\] Tester approved .*q901.* \| lead-done has ended\..* \| \[quiet: .*Drop lead/)
  assert.doesNotMatch(batch.split(' | lead-done')[0], /Reply only "ok"/)

  // With no Director running, a plain approval starts none and is still passive when replayed.
  host.exit('director')
  core.decideByUser('q902', 'approve', '')
  await advance(10_000)
  assert.equal(core.host.running('director'), false)
  assert.match(readFileSync(join(dataDir, 'director-pending.jsonl'), 'utf8'), /q902/)
  assert.equal(core.startDirector(), null)
  woke()
  await advance(20_000)
  assert.equal(woke(), '', 'a replayed approval woke the Director')
  assert.match(await turn(drop, 'Shall I go on?', false), /\[no action\].*q902.*Drop lead/)

  // A background lead that stops moving still gets the sweep's line.
  let swept = ''
  for (let i = 0; i < 40 &&!/Sweep: Quiet lead[^|]*no movement/.test(swept); i++) {
    t.mock.timers.setTime(Date.now() + 5 * 60_000)
    await advance(70_000)
    swept += woke()
  }
  assert.match(swept, /Sweep: Quiet lead \(lead-quiet\)[^|]*no movement/)

  for (const id of [demo, quiet, drop]) await tool('stop_lead', { id, why: 'test' })
  /** A lead whose goal is typed but never shows in its transcript. */
  const startUnconfirmed = async (project: string): Promise<string> => {
    const id = `lead-${project.toLowerCase()}`
    writeFileSync(transcriptOf(id), '')
    assert.match(await tool('start_lead', { project, goal: `The ${project} goal.`, estimate_minutes: 600, estimate_tokens: 5_000_000 }), /^Started lead/)
    await hook(id, 'SessionStart', { source: 'startup' })
    await advance(2000)
    return id
  }
  const reported = (id: string): string[] => logs.filter((l) => !l.startsWith('Woke the Director')).filter((l) => l.includes(`(${id}) has not picked up`) ||(l.startsWith('Idle:') && l.includes(`(${id})`) && l.includes('not started')))

  // It worked and is waiting on a helper: neither the goal watch nor the idle check calls it not started.
  const busy = await startUnconfirmed('Busy')
  await hook(busy, 'UserPromptSubmit', { prompt: 'go' })
  say(busy, 'Starting a helper.')
  await hook(busy, 'Stop', { background_tasks: [{ status: 'running' }] })
  await advance(300_000)
  assert.deepEqual(reported(busy), [], 'a working lead was reported as not started')
  assert.equal(host.sent.filter((s) => s.id === busy).length, 1, 'the goal was typed into a working lead again')

  // The same idle reason for the same task wakes once, however many idle stretches there are.
  const idles = async (id: string, reply: string): Promise<number> => {
    const first = await turn(id, reply, false)
    woke()
    await advance(200_000)
    return `${first}\n${woke()}`.split(`Idle: Busy lead (${id})`).length - 1
  }
  assert.equal(await idles(busy, 'Still waiting on the helper.'), 1)
  assert.equal(await idles(busy, 'The helper has not replied.'), 0, 'the same idle reason woke the Director again')
  assert.equal(await idles(busy, 'All done.'), 1, 'a new reason did not wake')
  assert.equal(await idles(busy, 'All done.'), 0, 'the same reason woke again')
  assert.equal(await tool('message_lead', { id: busy, text: 'Wait for it.' }), `Sent to ${busy}.`)
  write(busy, { type: 'user', message: { content: 'Wait for it.' } })
  await advance(6000)
  assert.equal(await idles(busy, 'All done.'), 1, 'nothing came after a Director message')
  assert.equal(await idles(busy, 'All done.'), 0)
  assert.equal(await core.messageLeadAsUser(busy, 'Carry on then.'), true)
  assert.equal(await idles(busy, 'All done.'), 1, 'nothing came after a message from the panel')
  // Last: an unanswered question is filed to the inbox, which then holds the idle check.
  assert.equal(await idles(busy, 'Should I carry on?'), 1, 'a new question did not wake')
  await tool('stop_lead', { id: busy, why: 'test' })

  // A lead that never took its goal is still reported, once.
  const stuck = await startUnconfirmed('Stuck')
  await advance(400_000)
  assert.equal(reported(stuck).length, 1, reported(stuck).join('\n'))
  await hook(stuck, 'UserPromptSubmit', { prompt: 'a notification' })
  await advance(500)
  await hook(stuck, 'Stop')
  await advance(200_000)
  assert.equal(reported(stuck).length, 1, reported(stuck).join('\n'))
  await tool('stop_lead', { id: stuck, why: 'test' })

  // A leftover background command and a swallowed Enter: still nudged, and reported once the hold runs out.
  const server = await startUnconfirmed('Server')
  await hook(server, 'Stop', { background_tasks: [{ status: 'running' }] })
  const unsure = (): string[] => logs.filter((l) => !l.startsWith('Woke the Director') && l.includes(`(${server})`) && l.includes('may not have reached'))
  await advance(300_000)
  assert.equal(host.sent.filter((s) => s.id === server).length, 2, 'the goal was not typed again')
  assert.deepEqual([...reported(server), ...unsure()], [], 'reported while something was running')
  await advance(700_000)
  assert.equal(unsure().length, 1, 'never reported')
  assert.deepEqual(reported(server), [], 'said it had not started')
  await tool('stop_lead', { id: server, why: 'test' })

  // A turn the lead woke itself for (an old helper finishing) is not the goal being picked up.
  const woken = await startUnconfirmed('Wake')
  write(woken, { type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<task-id>a1</task-id>\n</task-notification>' } })
  say(woken, 'The old helper has finished.')
  await hook(woken, 'Stop')
  await advance(300_000)
  assert.equal(host.sent.filter((s) => s.id === woken).length, 2, 'the goal was not typed again')
  assert.equal(reported(woken).length, 1, reported(woken).join('\n'))
  await tool('stop_lead', { id: woken, why: 'test' })

  const note = (id: string): void => write(id, { type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<task-id>a1</task-id>\n</task-notification>' } })

  // A self-woken turn that writes more than the tail holds, before the watch looks: still not the goal being picked up.
  const big = await startUnconfirmed('Big')
  note(big)
  say(big, 'x'.repeat(300 * 1024))
  say(big, 'The old helper has finished.')
  await hook(big, 'Stop')
  await advance(300_000)
  assert.equal(host.sent.filter((s) => s.id === big).length, 2, 'a large self-woken turn counted as the goal being taken')
  await tool('stop_lead', { id: big, why: 'test' })

  // Self-wakes closer together than the first nudge do not put it off for ever, and nothing is typed during one.
  const flap = await startUnconfirmed('Flap')
  const typed = (): number => host.sent.filter((s) => s.id === flap).length
  for (let i = 0; i < 8; i++) {
    await advance(30_000)
    const count = typed()
    await hook(flap, 'UserPromptSubmit', { prompt: 'a notification' })
    note(flap)
    await advance(10_000)
    assert.equal(typed(), count,'typed into a lead that was not at its prompt')
    await hook(flap, 'Stop')
  }
  assert.equal(typed(), 2, 'the goal was never typed again')
  assert.equal(reported(flap).length, 1, reported(flap).join('\n'))
  await tool('stop_lead', { id: flap, why: 'test' })

  const typedInto = (id: string): number => host.sent.filter((s) => s.id === id).length

  // A self-woken turn whose notification is further back than the watch reads: still not the goal being picked up.
  const deep = 'lead-deep'
  writeFileSync(transcriptOf(deep), '')
  assert.match(await tool('start_lead', { project: 'Deep', goal: 'The Deep goal.', estimate_minutes: 600, estimate_tokens: 5_000_000 }), /^Started lead/)
  await hook(deep, 'SessionStart', { source: 'startup' })
  note(deep)
  for (let i = 0; i < 4; i++) write(deep, { type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(300 * 1024) }] } })
  await advance(2000)
  say(deep, 'The old helper has finished.')
  await hook(deep, 'Stop')
  await advance(100_000)
  assert.equal(typedInto(deep), 2, 'work from an unknown turn counted as the goal being taken')
  // The goal's record, written in two halves across two looks, is still read.
  const record = JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: host.sent.filter((s) => s.id === deep).at(-1)!.text } })
  appendFileSync(transcriptOf(deep), record.slice(0, 40))
  await advance(6000)
  appendFileSync(transcriptOf(deep), `${record.slice(40)}\n`)
  await advance(200_000)
  assert.deepEqual(reported(deep), [], 'a goal that was taken was reported')
  await tool('stop_lead', { id: deep, why: 'test' })

  // Paused from the panel: the Director has been told, so the Esc it finds is only logged.
  const pause = await startLead('Pause')
  woke()
  await hook(pause, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  say(pause, 'Working.', 'tool_use')
  assert.equal(core.pauseLead(pause), true)
  write(pause, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  await advance(15_000)
  assert.doesNotMatch(woke(), /stopped with Esc|Pause lead \(lead-pause\)/, 'a pause raised a turn-end event')
  assert.ok(logs.some((l) => /Pause lead.*paused/.test(l)), 'the paused turn end was not logged')
  assert.equal(typedInto(pause), 1)
  await tool('stop_lead', { id: pause, why: 'test' })
  // Stopped with Esc: no hook fires, only the record in the transcript. The turn counts as ended.
  const esc = await startLead('Esc')
  woke()
  await hook(esc, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  say(esc, 'Working.', 'tool_use')
  await advance(10_000)
  assert.doesNotMatch(woke(), /lead-esc/)
  write(esc, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  await advance(15_000)
  assert.match(woke(), /lead-esc.*stopped with Esc/s)
  assert.equal(typedInto(esc), 1, 'typed into an interrupted lead')
  // The same record does not end the next turn.
  await hook(esc, 'UserPromptSubmit', { prompt: 'go' })
  await advance(15_000)
  assert.doesNotMatch(woke(), /lead-esc/)
  // With a message still unconfirmed, nothing is pressed or typed again after Esc, and the event says so.
  assert.equal(await tool('message_lead', { id: esc, text: 'And this.' }), `Sent to ${esc}.`)
  write(esc, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } })
  await advance(200_000)
  assert.match(woke(), /lead-esc.*stopped with Esc.*message it was sent was not seen/s)
  assert.equal(typedInto(esc), 2, 'typed into an interrupted lead again')
  await tool('stop_lead', { id: esc, why: 'test' })

  // A turn that writes nothing for 15 minutes may be hung. The mocked clock is far from the real one, so file times are set.
  const hang = await startLead('Hang')
  const touch = (file: string): void => utimesSync(file, Date.now() / 1000, Date.now() / 1000)
  const helpers = join(root, hang, 'subagents')
  mkdirSync(helpers, { recursive: true })
  const helper = join(helpers, 'agent-a1.jsonl')
  writeFileSync(helper, '')
  writeFileSync(join(helpers, 'agent-a1.meta.json'), JSON.stringify({ finished: true }))
  let hung = ''
  const later = async (minutes: number): Promise<number> => {
    t.mock.timers.setTime(Date.now() + minutes * 60_000)
    await advance(130_000)
    hung += woke()
    return hung.split(`(${hang}) may be hung`).length - 1
  }
  await hook(hang, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  say(hang, 'Working.', 'tool_use')
  touch(transcriptOf(hang))
  touch(helper)
  assert.equal(await later(5), 0, 'called hung too early')
  touch(helper)
  assert.equal(await later(10), 0, 'called hung while a helper was writing')
  assert.equal(await later(15), 1, 'a hung turn was not reported')
  assert.equal(await later(30), 1, 'reported again')
  assert.equal(typedInto(hang), 1, 'typed into a hung lead')
  assert.equal(core.host.running(hang), true, 'a hung lead was stopped')
  // Waiting on background work is not hung.
  await hook(hang, 'Stop', { background_tasks: [{ status: 'running' }] })
  await advance(8000)
  hung = ''
  woke()
  assert.equal(await later(30), 0)

  // Wake filter: a sub-agent helper still working (no background shell) at a turn end.
  const helped = await startLead('Helper')
  const hDir = join(root, helped, 'subagents')
  mkdirSync(hDir, { recursive: true })
  const hFile = join(hDir, 'agent-h1.jsonl')
  const hMeta = join(hDir, 'agent-h1.meta.json')
  writeFileSync(hFile, '')
  writeFileSync(hMeta, '{}')
  touch(hFile)
  let refused = 0
  const refuse = (id: string): void => {
    const own = { command: `example ${++refused}` }
    appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: id, session: `s-${id}`, tool: 'Bash', input: own, key: actionKey('Bash', own), at: Date.now(), reason: 'example' }) + '\n')
  }
  const mark = logs.length
  assert.equal(await turn(helped, 'The review helper is still working.', false), '', 'woken with a helper working and nothing asked')
  assert.ok(logs.slice(mark).some((l) => /Helper lead.*still running.*not woken/.test(l)), 'the helper suppression was not logged')
  touch(hFile)
  assert.match(await turn(helped, 'Should I carry on?', false), /Helper lead \(lead-helper\)/, 'a question with a helper working did not wake')
  touch(hFile)
  assert.match(await turn(helped, 'The review helper is still working.', false, () => refuse(helped)), /guard/, 'a refusal with a helper working did not wake')
  // REPORT progress: logged only; REPORT done goes on.
  writeFileSync(hMeta, JSON.stringify({ finished: true }))
  const mark2 = logs.length
  assert.equal(await turn(helped, 'REPORT progress', false), '', 'a progress report woke the Director')
  assert.ok(logs.slice(mark2).some((l) => /Helper lead.*progress report/.test(l)), 'the progress report was not logged')
  assert.match(await turn(helped, 'REPORT done\nAll merged.', false), /Helper lead \(lead-helper\)/, 'REPORT done did not wake')
  const form = (ask: string): string => `REPORT progress\ndid: Ported the parser.\nchecks: unit tests pass\nnext: wire the CLI\nask: ${ask}`
  const mark3 = logs.length
  assert.equal(await turn(helped, form('none'), false), '', 'the full progress form with no ask woke the Director')
  assert.ok(logs.slice(mark3).some((l) => /Helper lead.*progress report/.test(l)), 'the full progress form was not logged')
  assert.match(await turn(helped, form('Should I drop the old table?'), false), /Helper lead \(lead-helper\)/, 'a progress form with an ask was filtered')
  assert.match(await turn(helped, form('approval to drop the old table'), false), /Helper lead \(lead-helper\)/, 'a progress form asking without a question mark was filtered')
  assert.equal(await turn(helped, form('None.'), false), '', 'ask: None. woke the Director')
  // A finished task with no helper running wakes.
  assert.match(await turn(helped, 'All done here.', false), /Helper lead \(lead-helper\)/, 'a finished task with no helper did not wake')
  // A new refusal after the turn ended, with a helper still running, is still reported.
  writeFileSync(hMeta, '{}')
  touch(hFile)
  // (A Stop that reports running tasks leaves the status at working with the turn ended.)
  assert.equal(await turn(helped, 'The review helper is still working.', true), '')
  touch(hFile)
  refuse(helped)
  await advance(70_000)
  assert.match(woke(), /guard/, 'a refusal after the turn ended was not reported')
  // The idle fallback (pane idle, no Stop): a helper still working and nothing held is logged, not woken.
  const idleLog = logs.length
  touch(hFile)
  await hook(helped, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  woke()
  await hook(helped, 'SessionEnd')
  await advance(12_000)
  assert.equal(woke(), '', 'an idle pane with a helper working woke the Director')
  assert.ok(logs.slice(idleLog).some((l) => /Helper lead.*went idle.*still running.*not woken/.test(l)), 'the idle skip was not logged')
  await tool('stop_lead', { id: helped, why: 'test' })
  // The same with a refusal held against the lead wakes.
  const idler = await startLead('Idler')
  const iDir = join(root, idler, 'subagents')
  mkdirSync(iDir, { recursive: true })
  const iFile = join(iDir, 'agent-i1.jsonl')
  writeFileSync(iFile, '')
  writeFileSync(join(iDir, 'agent-i1.meta.json'), '{}')
  touch(iFile)
  await hook(idler, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  refuse(idler)
  await advance(10_000)
  touch(iFile)
  woke()
  await hook(idler, 'SessionEnd')
  await advance(70_000)
  const idleWoke = woke()
  assert.match(idleWoke, /Idler lead \(lead-idler\)/, `an idle pane with a refusal held did not wake: ${idleWoke}`)
  await tool('stop_lead', { id: idler, why: 'test' })
})
