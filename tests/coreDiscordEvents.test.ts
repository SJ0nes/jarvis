// Which of the Director's replies to lead events reach Discord: the real core, its real hook endpoint and Director
// tools, with a stand-in session host (no claude, no PTY) and a stand-in discordReply, so nothing is sent anywhere.
// Everything it reads or writes is in a temp folder, the home folder included.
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
import { actionKey } from '../src/main/waiting.ts'

/** Records what the core would have typed into each session. */
function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  /** `send`: the next send to this session waits for `settle`. `stop`: a stop reports the exit, then waits for this. */
  const hold: { send?: string; settle?: (ok: boolean) => void; stop?: Promise<void> } = {}
  const pane = { text: '' }
  const exit = (id: string, requested: boolean): void => {
    if (sessions.delete(id)) onExit?.(id, 0, { requested, tail: '' })
  }
  const create: typeof createHost = (deps) => ((onExit = deps?.onExit), {
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: (id, text) => {
      sent.push({ id, text })
      if (hold.send !== id) return Promise.resolve(sessions.has(id))
      hold.send = undefined
      return new Promise<boolean>((done) => (hold.settle = done))
    },
    stop: async (id) => {
      if (!hold.stop) return void sessions.delete(id)
      exit(id, true)
      await hold.stop
    },
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => pane.text,
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  return { create, sent, hold, pane, exit }
}

test('replies to lead events reach Discord only when the user is there or asked to be told', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-discordevents-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDirs = { Demo: join(root, 'demo'), Other: join(root, 'other') }
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...Object.values(projectDirs)]) mkdirSync(d, { recursive: true })
  // Claude's settings and trust list are read from the home folder; no brief and no post watcher.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [...Object.values(projectDirs), repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))
  for (const [name, dir] of Object.entries(projectDirs)) writeFileSync(join(mapDir, 'Projects', `${name}.md`), `---\nfolder: '${dir}'\n---\n\n# ${name}\n`)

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

  const dms: string[] = []
  const host = standInHost()
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create, discordReply: (text) => void dms.push(text) })
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    // A failed assertion must not leave shutdown waiting on a stop the test is holding open.
    host.hold.stop = undefined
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
  let seq = 0
  const toDirector = (): string[] => host.sent.filter((s) => s.id === 'director').map((s) => s.text)
  /** Waits for the next message typed into the Director and returns it, without answering it yet. */
  const nextMessage = async (): Promise<string> => {
    for (let i = 0; i < 40 && toDirector().length <= taken; i++) await advance(500)
    assert.ok(toDirector().length > taken, 'nothing was typed into the Director')
    return toDirector()[taken++]
  }
  /** The Director's turn on a message: its transcript and its hooks. Returns what went to Discord for it. */
  const answer = async (message: string, reply: string, whileBusy?: () => Promise<void>): Promise<string[]> => {
    const before = dms.length
    const n = ++seq
    await hook('director', 'UserPromptSubmit', { prompt: message })
    await whileBusy?.()
    write('director', { type: 'user', uuid: `u${n}`, message: { content: message } })
    write('director', { type: 'assistant', uuid: `a${n}`, message: { id: `m${n}`, content: [{ type: 'text', text: reply }] } })
    write('director', { type: 'system', subtype: 'turn_duration', uuid: `d${n}` })
    await hook('director', 'Stop')
    await advance(1000)
    return dms.slice(before)
  }
  const turn = async (reply: string, about: RegExp): Promise<string[]> => {
    const message = await nextMessage()
    assert.match(message, about)
    return answer(message, reply)
  }

  /** A lead started through the Director's own tool, which has taken its goal. */
  const startLead = async (project: string, extra: object = {}): Promise<string> => {
    const id = `lead-${project.toLowerCase()}`
    writeFileSync(transcriptOf(id), '')
    assert.match(await tool('start_lead', { project, goal: `The ${project} goal.`, estimate_minutes: 600, estimate_tokens: 5_000_000, ...extra }), /^Started lead/)
    await hook(id, 'SessionStart', { source: 'startup' })
    await advance(2000)
    write(id, { type: 'user', message: { content: host.sent.filter((s) => s.id === id).at(-1)!.text } })
    await advance(6000)
    return id
  }
  const leadTurn = async (id: string): Promise<void> => {
    await hook(id, 'UserPromptSubmit', { prompt: 'go' })
    await advance(500)
    await hook(id, 'Stop')
  }
  const finished = (name: string): RegExp => new RegExp(`\\[Jarvis events\\].*${name} lead \\(lead-${name.toLowerCase()}\\) finished a turn`)

  assert.equal(core.startDirector(), null)
  writeFileSync(transcriptOf('director'), '')

  // (e) A keep-warm turn, with the user last on Discord.
  assert.ok(await core.tellFromDiscord('hello'))
  assert.deepEqual(await turn('Hello back.', /on Discord/), ['Hello back.'])
  t.mock.timers.setTime(Date.now() + 51 * 60_000)
  assert.deepEqual(await turn('Still here.', /keep-warm/), [], 'a keep-warm reply was sent')
  // Back before anything was done alone, so the clock jump leads to no away report here.
  assert.ok(await core.tellFromDiscord('hello again'))
  await turn('Hello again.', /on Discord/)

  // (a) After a Discord message, the reply about a lead event goes out.
  const demo = await startLead('Demo')
  await leadTurn(demo)
  assert.deepEqual(await turn('Demo has finished a step.', finished('Demo')), ['Demo has finished a step.'])
  const recorded = (text: string): { via?: string; alsoDiscord?: boolean } =>
    readFileSync(join(dataDir, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { text: string; via?: string; alsoDiscord?: boolean }).find((e) => e.text === text)!
  assert.equal(recorded('Demo has finished a step.').alsoDiscord, true)
  assert.equal(recorded('Demo has finished a step.').via, 'desk')

  // The away report is never summarised to Discord, even in a batch with a lead event. Something done alone first;
  // the jump is long enough to count as away and too short for a lead's hourly checks.
  await tool('message_lead', { id: demo, text: 'Keep going.' })
  write(demo, { type: 'user', message: { content: 'Keep going.' } })
  await advance(6000)
  t.mock.timers.setTime(Date.now() + 31 * 60_000)
  assert.ok(await core.tellFromDiscord('back again'))
  // The Director is busy with that message while the lead's turn ends, so the report and the lead event batch up.
  const back = await nextMessage()
  const welcomed = await answer(back, 'Welcome back.', async () => {
    await leadTurn(demo)
    await advance(5000)
  })
  assert.deepEqual(welcomed, ['Welcome back.'])
  const batch = await nextMessage()
  assert.match(batch, /\[back\]/)
  assert.match(batch, /Demo lead \(lead-demo\) finished a turn/)
  assert.deepEqual(await answer(batch, 'While you were away I did some things.'), [], 'the away report was sent')

  // (e) The user's own panel action is not a lead event.
  assert.ok(core.pauseLead(demo))
  assert.deepEqual(await turn('Noted, Demo is paused.', /paused lead-demo from its panel/), [], 'a panel action reply was sent')

  // (b) After a desk message it does not.
  assert.ok(await core.tell('I am at the desk'))
  await turn('Hello.', /at the desk/)
  await leadTurn(demo)
  assert.deepEqual(await turn('Demo has finished another step.', finished('Demo')), [], 'sent after a desk message')

  // (c) A tell_when_done task is reported even when closed before the reply is read; another lead's is not.
  assert.equal(await tool('message_lead', { id: demo, text: 'Carry on.', tell_when_done: true }), `Sent to ${demo}.`)
  await advance(1000)
  const other = await startLead('Other')
  await leadTurn(other)
  assert.deepEqual(await turn('Other has finished.', finished('Other')), [], 'sent about a lead nobody asked about')
  await leadTurn(demo)
  const about = await nextMessage()
  assert.match(about, finished('Demo'))
  await tool('close_task', { id: demo, outcome: 'done', why: 'test' })
  assert.deepEqual(await answer(about, 'Demo is done.'), ['Demo is done.'])
  const typedBefore = host.sent.filter((s) => s.id === demo).length
  assert.match(await tool('message_lead', { id: demo, text: 'Thanks.', tell_when_done: true }), /^Not sent to .*no open task/)
  await advance(1000)
  assert.equal(host.sent.filter((s) => s.id === demo).length, typedBefore, 'the refused message was typed')

  // A retask can ask to be told, and a later retask does not inherit it.
  const retask = async (extra: object, goal: string): Promise<void> => {
    assert.match(await tool('retask', { id: other, goal, estimate_minutes: 600, estimate_tokens: 5_000_000, why: 'test', ...extra }), /is compacting/)
    // Until the new goal is typed the lead is on old work, which nobody asked to be told about.
    await leadTurn(other)
    assert.deepEqual(await turn('Other is still on the old work.', finished('Other')), [], 'sent before the new goal was typed')
    write(other, { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } })
    await advance(COMPACT_POLL_MS + 2000)
    const typed = host.sent.filter((s) => s.id === other && s.text.startsWith('New goal') && s.text.includes(goal))
    assert.equal(typed.length, 1, 'the new goal was not typed')
    write(other, { type: 'user', message: { content: typed[0].text } })
    await advance(6000)
  }
  await retask({ tell_when_done: true }, 'The second goal.')
  await leadTurn(other)
  assert.deepEqual(await turn('Other has done the second goal.', finished('Other')), ['Other has done the second goal.'])
  await retask({}, 'The third goal.')
  await leadTurn(other)
  assert.deepEqual(await turn('Other has done the third goal.', finished('Other')), [], 'the flag was inherited by a retask')

  // (d) A reply holding an approval key is not sent, nor an event with a guard refusal, nor one with an approval waiting.
  assert.equal(await tool('message_lead', { id: other, text: 'Carry on.', tell_when_done: true }), `Sent to ${other}.`)
  await leadTurn(other)
  assert.deepEqual(await turn('Approve 0123456789abcdef for Other.', finished('Other')), [], 'a key was sent')
  const input = { command: 'git push' }
  const key = actionKey('Bash', input)
  await hook(other, 'UserPromptSubmit', { prompt: 'go' })
  appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: other, session: `s-${other}`, tool: 'Bash', input, key, at: Date.now(), reason: 'push' }) + '\n')
  await hook(other, 'Stop')
  assert.deepEqual(await turn('Other is held up.', /held up by the guard/), [], 'a guard refusal reply was sent')
  // A refusal already reported still holds back the lead's later turn ends.
  await leadTurn(other)
  assert.deepEqual(await turn('Other is still going.', finished('Other')), [], 'sent while the guard still holds the lead')

  /** Answers whatever else is on its way to the Director. */
  const drain = async (): Promise<void> => {
    for (let quiet = 0; quiet < 10; quiet++) {
      await advance(500)
      while (toDirector().length > taken) {
        await answer(toDirector()[taken++], 'Noted.')
        quiet = 0
      }
    }
  }
  /** ask_user gives up waiting through a (mocked) timer, so the clock has to move while the call is open. */
  const askApproval = async (approvalKey: string): Promise<string> => {
    const call = { done: false }
    const asking = tool('ask_user', { question: 'May Other push?', options: ['Yes', 'No'], approval_key: approvalKey }).then(() => void (call.done = true))
    for (let i = 0; i < 100 && !call.done; i++) await advance(500)
    await asking
    return core.questions().find((q) => q.approval)!.id
  }
  /** The Director answers the lead, which settles the refusals reported for it. */
  const nudge = async (text: string): Promise<void> => {
    await tool('message_lead', { id: other, text })
    write(other, { type: 'user', message: { content: text } })
    await advance(6000)
  }
  const afterTurn = async (id: string, name: string, reply: string): Promise<string[]> => {
    await leadTurn(id)
    return turn(reply, finished(name))
  }

  // The Director settles that refusal with a message: its prose stays held for the rest of the task.
  await nudge('Do not push.')
  await drain()
  assert.deepEqual(await afterTurn(other, 'Other', 'Other moved on.'), [], 'sent after a message settled the refusal')
  assert.deepEqual(await afterTurn(other, 'Other', 'Other moved on again.'), [], 'sent on a later turn of the same task')

  // An approval waiting for the lead holds its events back by itself.
  const first = await askApproval(key)
  await nudge('Leave the push.')
  await drain()
  assert.deepEqual(await afterTurn(other, 'Other', 'Other is still waiting.'), [], 'sent with an approval waiting for the lead')
  assert.ok(core.answerByUser(first, 'No'))
  await drain()
  // A new task is not held.
  await retask({ tell_when_done: true }, 'The fourth goal.')
  assert.deepEqual(await afterTurn(other, 'Other', 'Other carries on.'), ['Other carries on.'])

  // So does one filed after the event, even when it is answered before the reply is read.
  await leadTurn(other)
  const early = await nextMessage()
  const second = { command: 'git push origin second' }
  appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: other, session: `s-${other}`, tool: 'Bash', input: second, key: actionKey('Bash', second), at: Date.now(), reason: 'push' }) + '\n')
  await advance(6000)
  assert.ok(core.answerByUser(await askApproval(actionKey('Bash', second)), 'No'))
  assert.deepEqual(await answer(early, 'Other did a step.'), [], 'sent with an approval filed since the event')
  await advance(50_000)
  await drain()
  await nudge('Leave that too.')
  await drain()
  await retask({ tell_when_done: true }, 'The fifth goal.')
  await drain()

  // A permission prompt is an ask: the needs event is held back, and the turn end after it goes out again.
  await hook(other, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  await hook(other, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' })
  assert.deepEqual(await turn('Other asks permission.', /is waiting: Claude needs your permission/), [], 'a permission prompt reply was sent')
  await hook(other, 'UserPromptSubmit', { prompt: 'go' })
  await advance(500)
  await hook(other, 'Stop')
  assert.deepEqual(await turn('Other went on.', finished('Other')), ['Other went on.'])
  host.pane.text = 'Do you want to proceed?'
  for (let i = 0; i < 480 && toDirector().length <= taken; i++) await advance(500)
  assert.deepEqual(await turn('Other shows a prompt.', /permission prompt is showing/), [], 'an idle permission reply was sent')
  host.pane.text = ''
  await drain()

  // A send that fails takes its own entry out of the queue, not the one queued behind it.
  host.hold.send = 'director'
  await leadTurn(other)
  await nextMessage()
  assert.ok(await core.tell('while that is stuck'))
  const atDesk = await nextMessage()
  host.hold.settle!(false)
  assert.deepEqual(await answer(atDesk, 'Yes?'), [], 'a desk reply took the facts of the failed event')
  assert.deepEqual(await turn('Other, again.', finished('Other')), ['Other, again.'])
  await drain()

  // From here on only where the user last wrote can send a Demo event (its task is closed).
  const fromDiscord = async (): Promise<void> => {
    assert.ok(await core.tellFromDiscord('on my phone'))
    await turn('Here.', /on Discord/)
    await drain()
  }
  const demoSent = async (): Promise<boolean> => (await afterTurn(demo, 'Demo', 'Demo moved.')).length > 0
  await fromDiscord()
  core.decideFromDiscord('q999', 'ok', '', false)
  assert.equal(await demoSent(), true, 'a Discord decision counted as the desk')

  /** A turn on Demo's event in which the Director also messages Other. Returns what went to Discord. */
  const messagingOther = async (text: string, justBefore?: () => void): Promise<string[]> => {
    await leadTurn(demo)
    const aboutDemo = await nextMessage()
    assert.match(aboutDemo, finished('Demo'))
    return answer(aboutDemo, `Told Other: ${text}`, async () => {
      justBefore?.()
      await tool('message_lead', { id: other, text })
      write(other, { type: 'user', message: { content: text } })
    })
  }
  // A refusal the Director saw with read_lead, before the log was polled: the message still counts as answering it.
  await fromDiscord()
  const third = { command: 'git push origin third' }
  // Written with the clock still, so no timed poll reads it first.
  const refuse = (): void => appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify({ lead: other, session: `s-${other}`, tool: 'Bash', input: third, key: actionKey('Bash', third), at: Date.now(), reason: 'push' }) + '\n')
  const from = taken
  assert.deepEqual(await messagingOther('No third push.', refuse), [], 'sent after answering a refusal not yet polled')
  await advance(50_000)
  await drain()
  assert.equal(toDirector().slice(from).filter((m) => m.includes('origin third')).length, 1, 'the refusal was not reported exactly once')
  // A later message to that lead, written while answering another lead's event, holds that reply too.
  await nudge('Still no.')
  await drain()
  await fromDiscord()
  assert.deepEqual(await messagingOther('Carry on without it.'), [], 'prose about a held lead went out on another lead event')
  await drain()
  assert.equal(await demoSent(), true, 'an event queued after the message stayed held')

  const atTheDesk: [string, () => unknown][] = [
    ['an inbox answer', () => core.answerByUser('q999', 'yes')],
    ['an inbox decision', () => core.decideByUser('q999', 'ok', '')],
    ['a message to a lead', () => core.messageLeadAsUser(demo, 'hi')],
    ['a pause', () => core.pauseLead(demo)]
  ]
  for (const [what, act] of atTheDesk) {
    await fromDiscord()
    await act()
    await drain()
    assert.equal(await demoSent(), false, `sent after ${what} on the PC`)
  }

  // A turn typed in the Claude app: the user is on the phone, not on Discord.
  await fromDiscord()
  await answer('typed in the Claude app', 'On your phone.')
  assert.equal(await demoSent(), false, 'sent after a message from the Claude app')

  // A stop from the panel is the user's own action, even when its exit is reported alone, after a Discord message.
  let stopped = (): void => {}
  host.hold.stop = new Promise<void>((done) => (stopped = done))
  const stopping = core.stopLeadAsUser(other)
  assert.ok(await core.tellFromDiscord('on my phone'))
  await turn('Here.', /on Discord/)
  // "has ended" needs no action: it goes with the panel's own line, once the stop is done.
  stopped()
  await stopping
  assert.deepEqual(await turn('Other ended.', /lead-other has ended\..*stopped lead-other from its panel/), [], 'a panel stop reply was sent')
  host.hold.stop = undefined
  await drain()

  // A Director that exits takes its queued sends with it, so the turns of the next session are not shifted.
  assert.ok(core.pauseLead(demo))
  await nextMessage()
  host.exit('director', false)
  assert.equal(core.startDirector(), null)
  assert.ok(await core.tellFromDiscord('after the restart'))
  assert.deepEqual(await turn('Back with you.', /after the restart/), ['Back with you.'])

  // Stopping a lead from the panel counts as the desk too.
  await core.stopLeadAsUser(demo)
  await drain()
  const started = await startLead('Demo')
  assert.equal(await demoSent(), false, `sent after a stop of ${started} on the PC`)
})
