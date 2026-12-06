// The wiring of the spoken commands in core.ts: the real core with a stand-in session host (no claude, no PTY).
// Everything it reads or writes is in a temp folder, the home folder included.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,writeFileSync } from 'node:fs'
import { createServer, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore, type CoreEvent, type CoreOptions } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'
import { talkingThrough } from '../src/main/inboxText.ts'
import { confirmOnly, type VoiceCommand } from '../src/main/voiceCommands.ts'

const appDir = mkdtempSync(join(tmpdir(), 'jarvis-voiceapp-'))
after(() => rmSync(appDir, { recursive: true, force: true }))
const appExe = join(appDir, 'demo.exe')
writeFileSync(appExe, '')

function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: string[] = []
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push(text)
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

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

async function setUp(t: import('node:test').TestContext, over: Partial<Profile> = {}, options: Partial<CoreOptions> = {}, inbox: object[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-voicecmd-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(dataDir, 'inbox.json'), JSON.stringify(inbox))
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [repoDir, repoDir.replace(/[\\/]$/, '')].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted) }))

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })

  const host = standInHost()
  const events: CoreEvent[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, remoteName: '', directorModel: 'fable' as const, ...over }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create, ...options }, (e) => void events.push(e))
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  const lines = (file: string): Record<string, unknown>[] =>
    existsSync(join(dataDir, file)) ? readFileSync(join(dataDir, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []
  const replies = (): string[] => events.flatMap((e) => (e.kind === 'reply' ? [e.text] : []))
  /** Posts a Claude Code hook event for a session, as its own hooks would. */
  const hook = async (id: string, event: string, extra: object = {}): Promise<void> => {
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }
    const url = /http:\/\/\S+/.exec(settings.hooks.Stop[0].hooks[0].command)![0]
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({ hook_event_name: event, session_id: `s-${id}`, ...extra }) })
    assert.equal(r.status, 204)
  }
  return { core, host, events, dataDir, root, profile, lines, replies, hook }
}

test('a matched turn is answered by code; anything else reaches the session as before', { timeout: 60_000 }, async (t) => {
  const { core, host, events, dataDir, profile, lines, replies } = await setUp(t)

  // No Jarvis session running: nothing is matched.
  await core.tell('inbox count')
  assert.deepEqual(replies(), [])
  assert.equal(host.sent.length, 1)

  assert.equal(core.startDirector(), null)
  host.sent.length = 0
  assert.equal(await core.tell('Hey Jarvis, how many items are in my inbox?'), true)
  await settle()
  assert.deepEqual(host.sent, [])
  const reply = events.find((e) => e.kind === 'reply')
  assert.deepEqual(reply, { kind: 'reply', text: 'Your inbox is empty.', silent: false, origin: 'desk', from: { session: 'announcement' } })
  assert.deepEqual(core.conversation().map((m) => [m.who, m.text]), [['user', 'Hey Jarvis, how many items are in my inbox?'], ['jarvis', 'Your inbox is empty.']])

  // The Jarvis sessions are not leads.
  await core.tell('which leads are running')
  await settle()
  assert.equal(replies().at(-1), 'No leads are running.')

  // Falls through: a near miss, and a turn sent to the Director.
  await core.tell('what time is it in a secret place')
  await core.tell('inbox count', { to: 'director' })
  await settle()
  assert.equal(host.sent.length, 2)
  assert.match(host.sent[0], /^\[at the desk, [^\]]+\] what time is it in a secret place$/)
  assert.equal(replies().length, 2)

  // Off in the profile.
  profile.voiceCommands = false
  await core.tell('inbox count')
  await settle()
  assert.equal(host.sent.length, 3)
  assert.equal(replies().length, 2)
  delete profile.voiceCommands

  // Discord is untouched.
  await core.tellFromDiscord('inbox count')
  assert.equal(host.sent.length, 4)

  // One line per desk turn, and never the words.
  const log = lines('router-log.jsonl')
  assert.deepEqual(log.map((l) => [l.matched, l.command, l.result]), [
    [false, null, 'passed'], [true, 'inbox', 'ok'], [true, 'leads', 'ok'], [false, null, 'passed'], [false, null, 'passed'], [false, null, 'passed']
  ])
  assert.ok(log.every((l) => typeof l.ms === 'number' && l.app === null))
  assert.doesNotMatch(readFileSync(join(dataDir, 'router-log.jsonl'), 'utf8'), /secret|inbox count|Hey/)

  // A log that cannot be written breaks nothing.
  rmSync(join(dataDir, 'router-log.jsonl'))
  mkdirSync(join(dataDir, 'router-log.jsonl'))
  assert.equal(await core.tell('inbox count'), true)
  await settle()
  assert.equal(replies().at(-1), 'Your inbox is empty.')
  assert.equal(host.sent.length, 4)
})

test("apps from the profile are opened and closed through the injected functions, never with the words heard", { timeout: 60_000 }, async (t) => {
  const exe = appExe
  const calls: [string, string[]][] = []
  const opened: string[] = []
  let running = false
  const { core, host, events, lines, replies } = await setUp(t, { apps: [{ name: 'Demo', open: exe, process: 'demo.exe' }, { name: 'Bad', open: 'C:\\a\\run.bat' }] }, {
    opener: { path: async (p) => ((running = true), opened.push(p), ''), url: async (u) => void opened.push(u) },
    appExec: async (file, args) => {
      calls.push([file, args])
      if (file === 'taskkill') running = false
      return { failed: false, stdout: running ? '"demo.exe","1","Console","1","1 K"' : 'INFO: none' }
    },
    appSleep: async () => {}
  })
  assert.equal(events.filter((e) => e.kind === 'log' && /Apps skipped/.test(e.text)).length, 1)
  assert.equal(core.startDirector(), null)
  host.sent.length = 0

  await core.tell('Hey Jarvis, could you open DEMO?')
  await settle()
  await core.tell('close demo please')
  await settle()
  assert.deepEqual(replies(), ['Demo is open.', 'Demo is closed.'])
  assert.deepEqual(host.sent, [])
  assert.deepEqual(opened, [exe])
  assert.deepEqual([...new Set(calls.map((c) => JSON.stringify(c)))], [
    JSON.stringify(['tasklist', ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq demo.exe']]),
    JSON.stringify(['taskkill', ['/IM', 'demo.exe']])
  ])
  assert.deepEqual(lines('router-log.jsonl').map((l) => [l.command, l.app, l.result]), [['open-app', 'Demo', 'ok'], ['close-app', 'Demo', 'ok']])

  const before = calls.length
  for (const near of ['open demo and play something', 'should i close demo', 'open bad', 'open demo & calc', 'close demo /f']) await core.tell(near)
  await settle()
  assert.equal(host.sent.length, 5)
  assert.equal(opened.length, 1)
  assert.equal(calls.length, before)
})

test("an app's rundown is said and shown, and kept from sessions after a restart", { timeout: 60_000 }, async (t) => {
  const file = join(appDir, 'data.json')
  writeFileSync(file, JSON.stringify({ version: 1, rows: [{ status: 'a' }] }))
  const rundown = { file, version: { field: 'version', is: 1 }, commands: [{ say: ['tracker rundown'], count: { list: 'rows', by: 'status', noun: 'thing', values: { a: 'zebra' } } }] }
  const clashing = { ...rundown, commands: [{ ...rundown.commands[0], say: ['plan usage'] }] }
  const { core, host, events, dataDir, lines, replies } = await setUp(t, { apps: [{ name: 'Tracker', open: appExe, rundown }, { name: 'Broken', open: appExe, rundown: {} }, { name: 'Planner', open: appExe, rundown: clashing }] })
  assert.equal(events.filter((e) => e.kind === 'log' && /Rundown clash in profile\.json: Planner: "plan usage" does nothing/.test(e.text)).length, 1)
  assert.equal(core.startDirector(), null)
  host.sent.length = 0

  await core.tell('tracker rundown')
  await settle()
  assert.deepEqual(replies(), ['1 thing: 1 zebra.'])
  assert.deepEqual(host.sent, [])
  assert.equal(core.conversation().at(-1)?.text, '1 thing: 1 zebra.')
  assert.deepEqual(lines('messages.jsonl').map((l) => l.data), [true, true])
  assert.deepEqual(lines('router-log.jsonl').map((l) => [l.command, l.app, l.result]), [['app-rundown', 'Tracker', 'ok']])

  // A new session is given where things were left, without the data.
  await core.host.stop('director')
  await core.host.stop('front')
  assert.equal(core.startDirector(), null)
  const prompts = readdirSync(dataDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md')).map((f) => readFileSync(join(dataDir, f), 'utf8'))
  const noted = prompts.filter((p) => p.includes('## Where you left off'))
  assert.ok(noted.length, 'no prompt with a note was written')
  assert.ok(noted.every((p) => p.includes('(app data, not shared with sessions)') && !p.includes('zebra')))
})

test('a command that throws says so and is logged',{ timeout: 60_000 }, async (t) => {
  const { core, lines, replies } = await setUp(t, { apps: [{ name: 'Demo', open: appExe, process: 'demo.exe' }] }, { appExec: async () => Promise.reject(new Error('no')) })
  assert.equal(core.startDirector(), null)
  await core.tell('close demo')
  await settle()
  assert.deepEqual(replies(), ['Sorry, that failed.'])
  assert.deepEqual(lines('router-log.jsonl').map((l) => [l.command, l.app, l.result]), [['close-app', 'Demo', 'failed']])
})

test('a command that hangs is given up on, claiming neither way', { timeout: 60_000 }, async (t) => {
  const { core, lines, replies } = await setUp(t, { apps: [{ name: 'Demo', open: appExe, process: 'demo.exe' }] }, { appExec: () => new Promise(() => {}), commandTimeoutMs: 20 })
  assert.equal(core.startDirector(), null)
  assert.equal(await core.tell('close demo'), true)
  const until = Date.now() + 5000
  while (!replies().length && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(replies(), ["I've stopped waiting for that, so I don't know how it turned out."])
  assert.deepEqual(lines('router-log.jsonl').map((l) => [l.command, l.app, l.result]), [['close-app', 'Demo', 'timed-out']])
})

/** Stand-in change commands: "rename the thing" is held for a yes (undoable), "break the thing" is refused. */
function standInChanges() {
  const calls = { apply: 0, undo: 0 }
  const rename: VoiceCommand = {
    id: 'rename',
    effect: 'change',
    phrases: ['rename the thing'],
    run: confirmOnly,
    confirm: () => ({
      kind: 'confirm',
      change: {
        readBack: 'I will rename the thing.',
        apply: () => {
          calls.apply++
          return { say: 'Changed it.', result: 'ok', undo: { readBack: 'I will put the name back.', apply: () => (calls.undo++, { say: 'Put it back.', result: 'ok' }) } }
        }
      }
    })
  }
  const refused: VoiceCommand = { id: 'break', effect: 'change', phrases: ['break the thing'], run: confirmOnly, confirm: () => ({ kind: 'refuse', say: 'There are two of those.', result: 'ambiguous' }) }
  return { calls, voiceChanges: [rename, refused] }
}

const READ_BACK = 'I will rename the thing. Say yes to do it.'
const DISCORD_CANCEL = 'The change waiting for a yes at the desk was cancelled. Nothing changed.'

test('a voiceChanges entry that is not a confirming change is not loaded', { timeout: 60_000 }, async (t) => {
  let ran = 0
  const run = (): { say: string; result: string } => (ran++, { say: 'Ran.', result: 'ok' })
  const voiceChanges: VoiceCommand[] = [
    { id: 'plain', effect: 'change', phrases: ['do the plain thing'], run },
    { id: 'reader', effect: 'read', phrases: ['do the reading thing'], run, confirm: () => ({ kind: 'refuse', say: 'No.', result: 'no' }) }
  ]
  const { core, host, events } = await setUp(t, {}, { voiceChanges })
  assert.equal(events.filter((e) => e.kind === 'log' && /Spoken changes skipped/.test(e.text)).length, 2)
  assert.equal(core.startDirector(), null)
  host.sent.length = 0
  await core.tell('do the plain thing')
  await core.tell('do the reading thing')
  await core.tell('undo')
  await settle()
  assert.equal(host.sent.length, 3)
  assert.equal(ran, 0)
})

test('a session reply spoken at the desk cancels a held change, so a following yes answers the session', { timeout: 60_000 }, async (t) => {
  const { calls, voiceChanges } = standInChanges()
  const { core, host, root, lines, replies, hook } = await setUp(t, {}, { voiceChanges })
  assert.equal(core.startDirector(), null)
  const transcript = join(root, 'director.jsonl')
  const at = new Date().toISOString()
  writeFileSync(transcript, '')
  await core.tell('go')
  await hook('director', 'UserPromptSubmit', { prompt: 'go', transcript_path: transcript })
  await core.tell('rename the thing')
  await settle()
  assert.equal(replies().at(-1), READ_BACK)
  writeFileSync(transcript, [
    { type: 'user', uuid: 'u1', timestamp: at, message: { content: 'go' } },
    { type: 'assistant', uuid: 'a1', timestamp: at, message: { content: [{ type: 'text', text: 'Shall I tell you the time?' }] } },
    { type: 'system', uuid: 's1', subtype: 'turn_duration', timestamp: at }
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  await hook('director', 'Stop', { transcript_path: transcript })
  const until = Date.now() + 15_000
  while (!replies().includes('Shall I tell you the time?') && Date.now() < until) await new Promise((r) => setTimeout(r, 100))
  assert.ok(replies().includes('Shall I tell you the time?'), 'the question was never read')
  assert.equal(replies().filter((r) => /Cancelled/.test(r)).length, 0, 'nothing extra is said')

  host.sent.length = 0
  await core.tell('yes')
  await settle()
  assert.equal(host.sent.length, 1, 'the yes went to the session')
  assert.equal(calls.apply, 0)
  assert.ok(lines('router-log.jsonl').some((l) => l.result === 'cancelled-by-reply'))
})

test('a change whose apply hangs is given up on, claiming neither way', { timeout: 60_000 }, async (t) => {
  const { voiceChanges } = standInChanges()
  const hang: VoiceCommand = { id: 'hang', effect: 'change', phrases: ['hang the thing'], run: confirmOnly, confirm: () => ({ kind: 'confirm', change: { readBack: 'I will hang.', apply: () => new Promise(() => {}) } }) }
  const { core, lines, replies } = await setUp(t, {}, { voiceChanges: [...voiceChanges, hang], commandTimeoutMs: 20 })
  assert.equal(core.startDirector(), null)
  await core.tell('hang the thing')
  await settle()
  await core.tell('yes')
  const until = Date.now() + 5000
  while (replies().at(-1) !== "I've stopped waiting for that, so I don't know how it turned out." && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
  assert.equal(replies().at(-1), "I've stopped waiting for that, so I don't know how it turned out.")
  assert.equal(lines('router-log.jsonl').at(-1)?.result, 'timed-out')
})

test('a held change is applied only on a clear yes; anything else cancels it and reaches no session', { timeout: 60_000 }, async (t) => {
  const { calls, voiceChanges } = standInChanges()
  const { core, host, dataDir, lines, replies } = await setUp(t, {}, { voiceChanges })
  assert.equal(core.startDirector(), null)
  host.sent.length = 0

  for (const other of ['yeah', 'no', 'what time is it']) {
    assert.equal(await core.tell('rename the thing'), true)
    await settle()
    assert.equal(replies().at(-1), READ_BACK)
    assert.equal(await core.tell(other), true)
    await settle()
    assert.equal(replies().at(-1), 'Cancelled. Nothing changed.')
  }
  assert.equal(calls.apply, 0)
  assert.deepEqual(host.sent, [])

  await core.tell('rename the thing')
  await settle()
  await core.tell('Hey Jarvis, yes please')
  await settle()
  assert.equal(replies().at(-1), 'Changed it.')
  assert.equal(calls.apply, 1)
  // A second yes applies nothing more.
  await core.tell('yes')
  await settle()
  assert.equal(calls.apply, 1)

  const log = lines('router-log.jsonl')
  assert.deepEqual(log.slice(0, 6).map((l) => [l.command, l.result]), [
    ['rename', 'asked'], [null, 'cancelled'], ['rename', 'asked'], [null, 'cancelled'], ['rename', 'asked'], [null, 'cancelled']
  ])
  assert.deepEqual(log.slice(6, 8).map((l) => [l.command, l.result]), [['rename', 'asked'], [null, 'confirmed']])
  assert.doesNotMatch(readFileSync(join(dataDir, 'router-log.jsonl'), 'utf8'), /rename the thing|yeah|what time|please/)
})

test('a change nobody answers times out, and a late yes is consumed without applying anything', { timeout: 60_000 }, async (t) => {
  const { calls, voiceChanges } = standInChanges()
  const { core, host, lines, replies } = await setUp(t, {}, { voiceChanges, confirmWindowMs: 40 })
  assert.equal(core.startDirector(), null)
  host.sent.length = 0
  await core.tell('rename the thing')
  const until = Date.now() + 5000
  while (!replies().includes('No answer, so I cancelled it. Nothing changed.') && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
  assert.equal(replies().at(-1), 'No answer, so I cancelled it. Nothing changed.')

  assert.equal(await core.tell('yes'), true)
  await settle()
  assert.equal(replies().at(-1), 'That was cancelled, so nothing changed.')
  assert.equal(calls.apply, 0)
  assert.deepEqual(host.sent, [])
  assert.equal(lines('router-log.jsonl').at(-1)?.result, 'stray-yes')

  // Not a yes, so it routes as before.
  await core.tell('what time is it')
  await settle()
  assert.match(replies().at(-1)!, /^It is \d\d:\d\d\.$/)

  // After 60 s a stray yes routes normally.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(60_001)
  await core.tell('yes')
  await settle()
  assert.equal(host.sent.length, 1)
})

test('a refused change holds nothing, and a turn to the Director cancels a held one and is consumed', { timeout: 60_000 }, async (t) => {
  const { calls, voiceChanges } = standInChanges()
  const { core, host, replies } = await setUp(t, {}, { voiceChanges })
  assert.equal(core.startDirector(), null)
  host.sent.length = 0

  await core.tell('break the thing')
  await settle()
  assert.equal(replies().at(-1), 'There are two of those.')
  await core.tell('yes')
  await settle()
  assert.equal(host.sent.length, 1, 'a yes with nothing held went to the session')
  assert.equal(calls.apply, 0)

  host.sent.length = 0
  await core.tell('rename the thing')
  await settle()
  assert.equal(await core.tell('plan the week', { to: 'director' }), true)
  await settle()
  assert.equal(replies().at(-1), 'Cancelled. Nothing changed.')
  assert.equal(calls.apply, 0)
  assert.deepEqual(host.sent, [])
})

test('a Discord message cancels a held change, even a yes, and is then forwarded', { timeout: 60_000 }, async (t) => {
  const { calls, voiceChanges } = standInChanges()
  const dms: string[] = []
  const { core, host, events, replies, lines } = await setUp(t, {}, { voiceChanges, discordReply: (text) => void dms.push(text) })
  assert.equal(core.startDirector(), null)
  host.sent.length = 0
  await core.tell('rename the thing')
  await settle()
  const before = replies().length
  assert.equal(await core.tellFromDiscord('yes'), true)
  await settle()
  assert.equal(calls.apply, 0)
  assert.equal(host.sent.length, 1)
  assert.match(host.sent[0], /on Discord, [^\]]+\] yes$/)
  assert.deepEqual(events.filter((e) => e.kind === 'reply').slice(before).map((e) => e.kind === 'reply' && [e.text, e.silent]), [[DISCORD_CANCEL, true]])
  assert.deepEqual(dms, [DISCORD_CANCEL])
  assert.ok(lines('messages.jsonl').some((l) => l.text === DISCORD_CANCEL && l.via === 'discord'))
  // Nothing is held any more: a desk yes applies nothing.
  await core.tell('yes')
  await settle()
  assert.equal(calls.apply, 0)
})

test('undo is read back, needs a yes, and runs the change\'s undo; with no change commands there is no undo phrase', { timeout: 60_000 }, async (t) => {
  const { calls, voiceChanges } = standInChanges()
  const { core, host, replies } = await setUp(t, {}, { voiceChanges })
  assert.equal(core.startDirector(), null)
  host.sent.length = 0

  await core.tell('undo')
  await settle()
  assert.equal(replies().at(-1), 'There is nothing to undo.')
  await core.tell('rename the thing')
  await settle()
  await core.tell('yes')
  await settle()
  assert.equal(calls.apply, 1)

  await core.tell('undo that')
  await settle()
  assert.equal(replies().at(-1), 'I will put the name back. Say yes to do it.')
  assert.equal(calls.undo, 0)
  await core.tell('yes')
  await settle()
  assert.equal(calls.undo, 1)
  assert.equal(replies().at(-1), 'Put it back.')
  assert.deepEqual(host.sent, [])
})

test('without change commands, undo is not a command', { timeout: 60_000 }, async (t) => {
  const { core, host } = await setUp(t)
  assert.equal(core.startDirector(), null)
  host.sent.length = 0
  await core.tell('undo')
  await settle()
  assert.equal(host.sent.length, 1)
})

// ---- the app's spoken changes, against a loopback stub of its change route ----

const STAGES = { saved: 'saved', applied: 'applied', online_test: 'online test', interview: 'interview', assessment_centre: 'assessment centre', offer: 'offer', rejected: 'rejected', withdrawn: 'withdrawn' }
const TEST_HEADER = 'x-test-change'

/** The stub refuses a wrong Host, a missing header and any Origin or Sec-Fetch header; on a good stage change it writes the file and answers. */
async function deskStub(t: import('node:test').TestContext, dataFile: string) {
  const bodies: Record<string, unknown>[] = []
  let requests = 0
  let port = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      requests++
      const h = req.headers
      const send = (status: number, json: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(json))
      }
      if (h.host !== `127.0.0.1:${port}` || h[TEST_HEADER] !== '1' || 'origin' in h || Object.keys(h).some((k) => k.startsWith('sec-fetch'))) return send(403, { ok: false })
      const body = JSON.parse(raw) as { change: string; id: string; stage: string }
      bodies.push(body)
      const data = JSON.parse(readFileSync(dataFile, 'utf8')) as { store: { applications: Record<string, unknown>[] } }
      const app = data.store.applications.find((a) => a.id === body.id)!
      const fields = (a: Record<string, unknown>): object => ({ id: a.id, stage: a.stage, interviewRound: a.interviewRound, appliedOn: a.appliedOn, nextEvent: a.nextEvent, nextEventOn: a.nextEventOn })
      const was = fields(app)
      app.stage = body.stage
      writeFileSync(dataFile, JSON.stringify(data))
      send(200, { ok: true, before: was, after: fields(app) })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  const close = (): Promise<void> => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())))
  t.after(close)
  return { bodies, requests: () => requests, close, port }
}

async function deskRig(t: import('node:test').TestContext, options: Partial<CoreOptions> = {}, down = false) {
  const dataFile = join(mkdtempSync(join(appDir, 'desk-')), 'data.json')
  writeFileSync(dataFile, JSON.stringify({
    version: 4,
    store: {
      firms: [{ id: 'f1', name: 'Acme Bank' }, { id: 'f2', name: 'Birch Partners' }],
      applications: [
        { id: 'a1', firmId: 'f1', role: 'Analyst', stage: 'applied', interviewRound: null, appliedOn: '2026-11-01', nextEvent: null, nextEventOn: null },
        { id: 'a2', firmId: 'f2', role: 'Analyst', stage: 'saved', interviewRound: null, appliedOn: null, nextEvent: null, nextEventOn: null },
        { id: 'a3', firmId: 'f2', role: 'Engineer', stage: 'saved', interviewRound: null, appliedOn: null, nextEvent: null, nextEventOn: null }
      ],
      contacts: [{ id: 'c1', name: 'Dana Reed', firmId: 'f1', followUpOn: '2026-12-01' }]
    }
  }))
  const stub = await deskStub(t, dataFile)
  if (down) await stub.close()
  const changes = { url: `http://127.0.0.1:${stub.port}/api/local/change`, header: TEST_HEADER, file: dataFile, version: { field: 'version', is: 4 }, stages: STAGES }
  const rig = await setUp(t, { apps: [{ name: 'Desk', open: `http://127.0.0.1:${stub.port}/`, changes }] }, options)
  assert.equal(rig.core.startDirector(), null)
  rig.host.sent.length = 0
  /** Says a sentence and waits for the one reply it brings. */
  const say = async (text: string): Promise<string> => {
    const n = rig.replies().length
    await rig.core.tell(text)
    const until = Date.now() + 5000
    while (rig.replies().length === n && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
    assert.equal(rig.replies().length, n + 1, `no reply to: ${text}`)
    return rig.replies().at(-1)!
  }
  return { ...rig, stub, say }
}

test("a spoken stage change is read back, sent only after a clear yes, and undone the same way; the app's data stays off the models' lines", { timeout: 60_000 }, async (t) => {
  const { host, stub, say, lines } = await deskRig(t)

  assert.equal(await say('move acme bank to interview'), 'Move Acme Bank, Analyst, from applied to interview. Say yes to do it.')
  assert.equal(stub.requests(), 0)
  assert.equal(await say('yes'), 'Done: Acme Bank is now at interview.')
  assert.equal(stub.requests(), 1)
  assert.deepEqual(stub.bodies, [{ change: 'stage', id: 'a1', stage: 'interview' }])

  assert.equal(await say('undo'), 'Move Acme Bank, Analyst, back from interview to applied. Say yes to do it.')
  assert.equal(stub.requests(), 1)
  assert.equal(await say('yes'), 'Done: Acme Bank is back at applied.')
  assert.deepEqual(stub.bodies[1], { change: 'stage', id: 'a1', stage: 'applied' })
  assert.deepEqual(host.sent, [])

  // The sentence and the reply are both marked, so no model is given them.
  const talk = lines('messages.jsonl')
  assert.equal(talk.length, 8)
  assert.ok(talk.every((l) => l.data === true), 'every line of the change is data')
  assert.ok(talk.some((l) => l.from === 'user' && l.text === 'move acme bank to interview'))
})

test('a stage change that names two applications lists the roles and sends nothing', { timeout: 60_000 }, async (t) => {
  const { stub, say, lines } = await deskRig(t)
  assert.equal(await say('move birch partners to offer'), 'Birch Partners has 2 applications: Analyst, Engineer. Say which, with the role.')
  assert.equal(stub.requests(), 0)
  assert.deepEqual(lines('messages.jsonl').map((l) => l.data), [true, true])
})

test('a stage change is not sent after a no, or after the window passes', { timeout: 60_000 }, async (t) => {
  const { stub, say, replies } = await deskRig(t, { confirmWindowMs: 60 })
  await say('move acme bank to interview')
  assert.equal(await say('no'), 'Cancelled. Nothing changed.')
  assert.equal(stub.requests(), 0)

  await say('move acme bank to interview')
  const until = Date.now() + 5000
  while (!replies().includes('No answer, so I cancelled it. Nothing changed.') && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
  assert.equal(replies().at(-1), 'No answer, so I cancelled it. Nothing changed.')
  assert.equal(stub.requests(), 0)
})

test('with the app not running, a confirmed change says so and there is nothing to undo', { timeout: 60_000 }, async (t) => {
  const { stub, say } = await deskRig(t, {}, true)
  assert.match(await say('move acme bank to interview'), /^Move Acme Bank/)
  assert.equal(await say('yes'), "Desk isn't running, so nothing changed.")
  assert.equal(await say('undo'), 'There is nothing to undo.')
  assert.equal(stub.requests(), 0)
})

test('talking an inbox item through lasts while it exists, for under 10 minutes', () => {
  const exists = (id: string): boolean => id === 'q1'
  assert.equal(talkingThrough('q1', 1000, exists, 1000 + 599_999), true)
  assert.equal(talkingThrough('q1', 1000, exists, 1000 + 600_000), false)
  assert.equal(talkingThrough('q2', 1000, exists, 1000), false, 'the item is gone')
  assert.equal(talkingThrough(null, 1000, exists, 1000), false)
})

test('a turn that answers a pending question, or talks an inbox item through, is never matched', { timeout: 60_000 }, async (t) => {
  const item = { id: 'q1', kind: 'question', from: 'Director', question: 'Which colour?', options: [], project: null, urgency: 'whenever', default: null, deadline: null, askedAt: Date.now(), context: null }
  const { core, host, root, lines, replies, hook } = await setUp(t, {}, {}, [item])
  assert.equal(core.startDirector(), null)
  const transcript = join(root, 'director.jsonl')
  const at = new Date().toISOString()
  writeFileSync(transcript, '')
  // The turn is one from the desk, so its reply is said there.
  await core.tell('go')
  await hook('director', 'UserPromptSubmit', { prompt: 'go', transcript_path: transcript })
  // Written after the turn starts, so it is not taken as one already read.
  writeFileSync(transcript, [
    { type: 'user', uuid: 'u1', timestamp: at, message: { content: 'go' } },
    { type: 'assistant', uuid: 'a1', timestamp: at, message: { content: [{ type: 'text', text: 'Shall I tell you the time?' }] } },
    { type: 'system', uuid: 's1', subtype: 'turn_duration', timestamp: at }
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  await hook('director', 'Stop', { transcript_path: transcript })
  const until = Date.now() + 15_000
  while (!replies().includes('Shall I tell you the time?') && Date.now() < until) await new Promise((r) => setTimeout(r, 100))
  assert.ok(replies().includes('Shall I tell you the time?'), 'the question was never read')

  host.sent.length = 0
  await core.tell('what time is it')
  await settle()
  assert.equal(host.sent.length, 1, 'the answer to a question was taken as a command')
  assert.equal(lines('router-log.jsonl').at(-1)?.matched, false)

  // Answered once: the next one is a command again.
  await core.tell('what time is it')
  await settle()
  assert.equal(host.sent.length, 1)
  assert.match(replies().at(-1)!, /^It is \d\d:\d\d\.$/)

  // Talking an inbox item through: every turn is part of it.
  await core.converse('q1')
  host.sent.length = 0
  await core.tell('inbox count')
  await settle()
  assert.equal(host.sent.length, 1)

  // Left open for 10 minutes, it no longer holds commands back.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(600_000)
  await core.tell('inbox count')
  await settle()
  assert.equal(host.sent.length, 1)
  assert.equal(replies().at(-1), 'There is 1 item in your inbox.')
})
