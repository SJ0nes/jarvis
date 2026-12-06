// One decision, one inbox item: the Director's batch ask shows every command in full (a bad key is rejected by name, a push
// refuses the batch), and a lead's held question carries that lead's open refusals so a bare yes approves them.
// The real core, Director tools and guard decision, with a stand-in session host. Everything is in a temp folder.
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

test('one decision is one item: batch asks in full, held questions carry the lead\'s refusals', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-oneask-'))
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
  const notes: { id?: string; question?: string; approval?: boolean }[] = []
  const closedItems: string[] = []
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: host.create, notify: (i) => notes.push(i as (typeof notes)[number]) }, (e) => {
    if (e.kind === 'question-closed') closedItems.push(e.id)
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
  const approvals = join(dataDir, 'approvals.json')

  async function lead(project: string, session: string) {
    const transcript = join(root, `${session}.jsonl`)
    writeFileSync(transcript, '')
    const write = (record: object): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')
    const started = await core.startLead(project, 'The goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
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
    const goal = host.sent.find((s) => s.id === id)!.text
    write({ type: 'user', message: { content: goal } })
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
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
    let turn = 0
    /** The lead's turn ends on a question; the held question is filed once the hold runs out. */
    const askUser = async (text: string): Promise<void> => {
      write({ type: 'assistant', message: { id: `m${++turn}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
      await hook({ hook_event_name: 'Stop' })
      await advance(6000)
    }
    const again = async (): Promise<void> => {
      await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'carry on' })
      await advance(2000)
    }
    return { id, guarded, refused, askUser, again }
  }

  const publish = (n: number): string => `npm publish --tag ${'release-candidate-'.repeat(12)}${n}`
  const asked = async (args: Record<string, unknown>): Promise<string> => {
    const state = { settled: false }
    const pending = call('ask_user', args).finally(() => (state.settled = true))
    while (!state.settled) {
      t.mock.timers.tick(1)
      await new Promise((r) => setImmediate(r))
    }
    return JSON.stringify(await pending)
  }

  // Item 12: five long commands in one batch item, each in full; a key not in the log is rejected by name.
  const a = await lead('Demo', 's1')
  const longKeys: string[] = []
  for (let n = 1; n <= 5; n++) {
    assert.ok(publish(n).length > 200)
    longKeys.push(await a.refused(publish(n)))
  }
  const missing = 'f'.repeat(16)
  const before = core.questions().length
  const out = await asked({ question: 'May it run these?', lead: a.id, approval_keys: [...longKeys, missing] })
  assert.match(out, new RegExp(`Not asked: ${missing}|${missing} \\(`), out)
  const batch = core.questions().slice(before)
  assert.equal(batch.length, 1, 'one item for the whole batch')
  const shown = JSON.stringify(batch[0])
  for (let n = 1; n <= 5; n++) assert.ok(shown.includes(publish(n)), `command ${n} shown in full`)
  assert.ok(!shown.includes('[shown in part'))
  // What goes to the phone lists every command in full, not only the summary.
  const batchNote = notes.find((x) => x.id === batch[0].id)
  assert.ok(batchNote, 'the batch was notified')
  for (let n = 1; n <= 5; n++) assert.ok(batchNote.question?.includes(publish(n)), `command ${n} in the notify text`)
  core.answerByUser(batch[0].id, 'Yes')
  await advance(3000)
  for (let n = 1; n <= 5; n++) assert.equal(a.guarded(publish(n)).d.allow, true, `command ${n} approved by the yes`)

  // A batch holding a push is refused whole.
  const push = await a.refused('git push origin feature')
  const one = await a.refused(publish(6))
  const refusedBatch = await asked({ question: 'May it?', lead: a.id, approval_keys: [one, push] })
  assert.match(refusedBatch, /a batch never covers git push or merge; ask for that key on its own with approval_key/)
  assert.equal(core.questions().length, before, 'nothing was asked')

  // Item 11: the same held question filed twice is one item listing the lead's open keys; another lead's key is not on it.
  const b = await lead('Other', 's2')
  const otherKey = await b.refused(publish(90))
  const mine: string[] = []
  for (let n = 11; n <= 15; n++) mine.push(await a.refused(publish(n)))
  const question = 'Shall I carry on with the release?'
  await a.again()
  await a.askUser(question)
  await advance(11 * 60_000)
  await a.again()
  await a.askUser(question)
  await advance(11 * 60_000)
  const held = core.questions().filter((q) => q.from === a.id && q.question.includes('carry on with the release'))
  assert.equal(held.length, 1, 'one item for the repeated question')
  const item = held[0] as unknown as { id: string; question: string; items?: { text: string }[] }
  // The five new ones, and the one the refused push batch left open (its push key is never attached).
  assert.equal(item.items?.length, 6, JSON.stringify(item))
  assert.ok(item.items!.some((i) => i.text.includes(publish(6))))
  assert.ok(!item.items!.some((i) => i.text.includes('git push')))
  for (let n = 11; n <= 15; n++) assert.ok(item.items!.some((i) => i.text.includes(publish(n))))
  assert.ok(!item.items!.some((i) => i.text.includes(publish(90))), 'another lead\'s command is not attached')
  assert.ok(!JSON.stringify(item).includes(otherKey))
  assert.match(item.question, /also approves every command listed/)

  // "your call" approves nothing; a bare yes approves all five.
  core.answerByUser(item.id, 'your call')
  await advance(3000)
  for (let n = 11; n <= 15; n++) assert.equal(a.guarded(publish(n)).d.allow, false, `command ${n} not approved by "your call"`)
  assert.equal(b.guarded(publish(90)).d.allow, false, 'the other lead\'s command stays refused')
  // The held item's notify text lists the commands in full.
  const heldNote = notes.find((x) => x.id === item.id)
  assert.ok(heldNote?.approval)
  for (let n = 11; n <= 15; n++) assert.ok(heldNote.question?.includes(publish(n)), `command ${n} in the held notify text`)

  // A later refusal never grows an item the user was already shown: it is filed again, notified with the whole list.
  const q2 = 'Should I go on with the second release?'
  const k1 = await b.refused(publish(21))
  await b.again()
  await b.askUser(q2)
  await advance(11 * 60_000)
  const first = core.questions().filter((q) => q.from === b.id && q.question.includes('second release'))
  assert.equal(first.length, 1)
  const firstId = first[0].id
  assert.ok(first[0].items?.some((i) => i.text.includes(publish(21))))
  const k2 = await b.refused(publish(22))
  await b.again()
  await b.askUser(q2)
  await advance(11 * 60_000)
  const second = core.questions().filter((q) => q.from === b.id && q.question.includes('second release'))
  assert.equal(second.length, 1, 'one live item for the question')
  assert.notEqual(second[0].id, firstId, 'a new item id, since a key was added')
  assert.ok(closedItems.includes(firstId), 'the replaced item was closed with the question-closed event')
  assert.ok(second[0].items?.some((i) => i.text.includes(k1)) && second[0].items?.some((i) => i.text.includes(k2)))
  const note2 = notes.find((x) => x.id === second[0].id)
  assert.ok(note2, 'the new item was notified')
  assert.ok(note2.question?.includes(publish(21)) && note2.question?.includes(publish(22)), 'the notify text lists both')
  // A yes to the item the user was first shown approves nothing new.
  core.answerByUser(firstId, 'Yes')
  await advance(3000)
  assert.equal(b.guarded(publish(22)).d.allow, false, 'the later key is not approved through the old item')
  core.answerByUser(second[0].id, 'Yes')
  await advance(3000)
  assert.equal(b.guarded(publish(21)).d.allow, true)
  assert.equal(b.guarded(publish(22)).d.allow, true)

  const heldFor = async (words: string, n: number): Promise<{ id: string }> => {
    await b.refused(publish(n))
    await b.again()
    await b.askUser(words)
    await advance(11 * 60_000)
    const found = core.questions().filter((q) => q.from === b.id && q.question.includes(words.slice(0, 20)))
    assert.equal(found.length, 1)
    return found[0]
  }
  // A key approved elsewhere is closed: filing the same held question again does not attach it a second time.
  const closedHeld = await heldFor('Fifth release, go on now?', 41)
  const keyOf = (id: string): string => /key ([0-9a-f]{16})/.exec(JSON.stringify(core.questions().find((q) => q.id === id)))![1]
  const k41 = keyOf(closedHeld.id)
  const viaBatch = core.questions().length
  await asked({ question: 'May it run this?', lead: b.id, approval_keys: [k41] })
  const batchItem = core.questions().slice(viaBatch).find((q) => q.id !== closedHeld.id)!
  core.answerByUser(batchItem.id, 'Yes')
  await advance(3000)
  assert.equal(b.guarded(publish(41)).d.allow, true)
  await b.again()
  await b.askUser('Fifth release, go on now?')
  await advance(11 * 60_000)
  const refiled = core.questions().filter((q) => q.from === b.id && q.question.includes('Fifth release'))
  assert.equal(refiled.length, 1)
  assert.ok(!JSON.stringify(refiled[0]).includes(k41), 'the closed key is not attached again')

  // Only the user's yes approves a held item's keys. Discord's yes (PIN or not) and the Director's approve are turned away and
  // the item stays; the Director's free text (even "yes") reaches the lead as words, with every key left unapproved.
  const d1 = await heldFor('Third release, go on now?', 31)
  for (const pin of [true, false]) for (const decision of ['approve', 'ok'] as const) assert.match(core.decideFromDiscord(d1.id, decision, '', pin), /Jarvis inbox/)
  assert.match(core.decide(d1.id, 'approve', '', false), /Only Tester can approve/)
  assert.match(core.decide(d1.id, 'ok', '', false), /Only Tester can approve/)
  assert.ok(core.questions().some((q) => q.id === d1.id), 'the item is still open')
  assert.equal(b.guarded(publish(31)).d.allow, false)
  const sent = host.sent.length
  core.decide(d1.id, 'answer', 'yes', false)
  await advance(3000)
  assert.equal(b.guarded(publish(31)).d.allow, false, 'the Director\'s yes approved no key')
  assert.ok(!core.questions().some((q) => q.id === d1.id), 'the words were taken as the answer')
  assert.ok(host.sent.slice(sent).some((s) => s.id === b.id && /yes/i.test(s.text)), 'the words reached the lead')
  const d2 = await heldFor('Fourth release, go on now?', 32)
  assert.equal(core.answer(d2.id, 'yes'), true)
  await advance(3000)
  assert.equal(b.guarded(publish(32)).d.allow, false, 'a free-text yes approved no key')
  assert.ok(host.sent.slice(sent).some((s) => s.id === b.id && /yes/i.test(s.text)))
})
