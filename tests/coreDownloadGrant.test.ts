// Download grants through the real core (guard review item 13): a batch of refused downloads on the goal's own links
// carries one offer; only the user's bare yes makes the signed grant; it ends with the goal. Stand-in session host,
// everything in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

const LINKS = ['a1', 'a2', 'a3', 'a4', 'a5'].map((v) => `https://media.example/watch?v=${v}`)
const OUTSIDE = 'https://media.example/watch?v=zz'
const GOAL = `Pull the clips from (${LINKS[0]}), ${LINKS[1]}. <${LINKS[2]}> "${LINKS[3]}"; and ${LINKS[4]}: cut each to its slot.`
const watch = (url: string): string => `python -I tools/watch.py "${url}" --start 10 --end 20`

test('a goal that holds the links gets one offer; only the user\'s bare yes grants; it ends with the goal', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-dlgrant-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  for (const d of [home, dataDir, join(mapDir, 'Projects')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const dirs: Record<string, string> = {}
  const trust: Record<string, object> = {}
  for (const p of ['Demo', 'Other']) {
    dirs[p] = join(root, p.toLowerCase())
    mkdirSync(dirs[p], { recursive: true })
    trust[dirs[p].replace(/\\/g, '/')] = { hasTrustDialogAccepted: true }
    writeFileSync(join(mapDir, 'Projects', `${p}.md`), `---\nfolder: '${dirs[p]}'\n---\n\n# ${p}\n`)
  }
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: trust }))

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
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const notes: { id?: string; question?: string }[] = []
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: host.create, notify: (i) => notes.push(i as (typeof notes)[number]) })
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
  const approvals = join(dataDir, 'approvals.json')

  type Dl = { lead: string; taskId: string; prefix: string[]; urls: string[] }
  /** The downloads in the signed grants file: the one file in the data folder that holds a signed body. */
  const downloads = (): Dl[] => {
    for (const f of readdirSync(dataDir)) {
      if (!f.endsWith('.json') || !statSync(join(dataDir, f)).isFile()) continue
      try {
        const j = JSON.parse(readFileSync(join(dataDir, f), 'utf8')) as { body?: unknown; sig?: unknown }
        if (typeof j.body === 'string' && typeof j.sig === 'string') return (JSON.parse(j.body) as { downloads: Dl[] }).downloads
      } catch {
        /* not it */
      }
    }
    throw new Error('the signed grants file was not found')
  }

  async function lead(project: string, session: string, goal: string) {
    const transcript = join(root, `${session}.jsonl`)
    writeFileSync(transcript, '')
    const write = (record: object): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
    const started = await core.startLead(project, goal, 'sonnet', { minutes: 600, tokens: 5_000_000 })
    assert.ok(!('error' in started), JSON.stringify(started))
    const id = started.id
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
    const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
    const hook = async (body: object): Promise<void> => {
      const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: session, transcript_path: transcript, ...body }) })
      assert.equal(r.status, 204)
    }
    await advance(1000)
    await hook({ hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    const sent = host.sent.find((s) => s.id === id)!.text
    write({ type: 'user', message: { content: sent } })
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: sent })
    await advance(6000)
    const guarded = (command: string) => {
      const event = { tool_name: 'Bash', tool_input: { command }, cwd: dirs[project], session_id: session }
      return { event, d: decide(event, approvals, join(dataDir, 'rules.json')) }
    }
    const refused = async (command: string): Promise<string> => {
      const { event, d } = guarded(command)
      assert.equal(d.allow, false)
      appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify(refusalRecord(event, d, id)) + '\n')
      await advance(6000)
      return d.key as string
    }
    return { id, guarded, refused }
  }

  const asked = async (args: Record<string, unknown>): Promise<string> => {
    const state = { settled: false }
    const pending = call('ask_user', args).finally(() => (state.settled = true))
    while (!state.settled) {
      t.mock.timers.tick(1)
      await new Promise((r) => setImmediate(r))
    }
    return JSON.stringify(await pending)
  }
  const batch = async (a: { id: string; refused: (c: string) => Promise<string> }, commands: string[]) => {
    const keys: string[] = []
    for (const c of commands) keys.push(await a.refused(c))
    const before = core.questions().length
    await asked({ question: 'May it run these?', lead: a.id, approval_keys: keys })
    const added = core.questions().slice(before)
    assert.equal(added.length, 1, 'one item for the batch')
    return { item: added[0], keys }
  }

  // (a) five links from the goal: the item shows the offer; the bare yes makes the grant for this lead and task.
  const a = await lead('Demo', 's1', GOAL)
  const first = await batch(a, LINKS.map(watch))
  const shown = JSON.stringify(first.item)
  for (const u of LINKS) assert.ok(shown.includes(u), `link ${u} shown in full`)
  assert.match(shown, /until its current goal ends/)
  assert.match(shown, /python -I tools\/watch\.py/)
  // The inbox shows an approval's detail inline (itemShape), and what goes to the phone carries the offer too.
  const offerNote = notes.find((x) => x.id === first.item.id)
  assert.ok(offerNote, 'the batch was notified')
  assert.match(offerNote.question ?? '', /until its current goal ends/)
  for (const u of LINKS) assert.ok(offerNote.question?.includes(u), `link ${u} in the notify text`)
  assert.deepEqual(downloads(), [], 'nothing granted before the answer')

  // (b) "your call" approves nothing and grants nothing.
  core.answerByUser(first.item.id, 'your call')
  await advance(3000)
  assert.deepEqual(downloads(), [])
  for (const u of LINKS) assert.equal(a.guarded(watch(u)).d.allow, false, `${u} still asks`)

  // The same batch asked again: a Director answer grants nothing either; the user's bare yes does.
  const second = await batch(a, LINKS.map(watch))
  core.answerByUser(second.item.id, 'Yes, but only the first two')
  await advance(3000)
  assert.deepEqual(downloads(), [], 'a conditional yes grants nothing')
  const third = await batch(a, LINKS.map(watch))
  core.answerByUser(third.item.id, 'Yes')
  await advance(3000)
  const made = downloads()
  assert.equal(made.length, 1, JSON.stringify(made))
  assert.equal(made[0].lead, a.id)
  assert.ok(made[0].taskId)
  assert.deepEqual(made[0].prefix, ['python', '-I', 'tools/watch.py'])
  assert.deepEqual([...made[0].urls].sort(), [...LINKS].sort())

  // (c) a link not in the goal: no offer, the key is still asked once.
  // (a different program from the grant just made, so the guard still refuses these)
  const get = (url: string): string => `python -I tools/get.py "${url}" --start 10 --end 20`
  const outside = await batch(a, [get(LINKS[0]), get(OUTSIDE)])
  assert.ok(!/until its current goal ends/.test(JSON.stringify(outside.item)), 'no offer for a link outside the goal')
  assert.equal(outside.item.items?.length, 2)
  // (d) mixed programs: no offer.
  const mixed = await batch(a, [get(LINKS[0]), `python -I tools/other.py "${LINKS[1]}"`])
  assert.ok(!/until its current goal ends/.test(JSON.stringify(mixed.item)), 'no offer for mixed programs')
  core.answerByUser(outside.item.id, 'No')
  core.answerByUser(mixed.item.id, 'No')
  assert.equal(downloads().length, 1, 'a no leaves the standing grant as it was')

  // (e) the grant ends with the task.
  const out = await call('close_task', { id: a.id, outcome: 'done', why: 'finished' })
  assert.ok(!out.isError, JSON.stringify(out))
  assert.deepEqual(downloads(), [], 'closing the task ends the grant')

  // (e) and with a retask (a new task id).
  const b = await lead('Other', 's2', GOAL)
  const forB = await batch(b, LINKS.map(watch))
  core.answerByUser(forB.item.id, 'Yes')
  await advance(3000)
  assert.equal(downloads().length, 1)
  assert.equal(downloads()[0].lead, b.id)
  const re = await call('retask', { id: b.id, goal: `Something else with no links.`, estimate_minutes: 30, estimate_tokens: 100_000, why: 'new work' })
  assert.ok(!re.isError, JSON.stringify(re))
  await advance(3000)
  assert.deepEqual(downloads(), [], 'a new goal ends the grant')

  // A yes after the task changed makes no grant.
  const back = await call('retask', { id: b.id, goal: GOAL, estimate_minutes: 30, estimate_tokens: 100_000, why: 'links again' })
  assert.ok(!back.isError, JSON.stringify(back))
  await advance(3000)
  const late = await batch(b, LINKS.map((u) => `${watch(u)} --again`))
  await call('close_task', { id: b.id, outcome: 'stopped', why: 'test' })
  core.answerByUser(late.item.id, 'Yes')
  await advance(3000)
  assert.deepEqual(downloads(), [], 'a yes for a goal that already ended grants nothing')
})
