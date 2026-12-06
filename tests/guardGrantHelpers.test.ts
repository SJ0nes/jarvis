import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, refusalRecord, seenFile } from '../hooks/guard.mjs'
import { browserCalls, writeCallsRecord } from './guardFixtures.ts'

// A standing permission is not honoured for the lead's helpers (sub-agents). Claude Code gives a hook inside a helper
// the main session's transcript_path plus agent_id; the helper's own transcript can be written by the lead or a sibling
// helper without tainting it, so no transcript can vouch for a helper's tab. The refusal says so and why.
// The lead's own refusals say why its live grant did not apply.

const P = 'mcp__claude-in-chrome__'
const HOUR = 3600_000
const APP = 'http://localhost:5173/board'
const AGENT = 'a0fixture0helper1'

type Kind = 'drag' | 'type' | 'key' | 'network'
type Tab = [number, string, string]
type Entry = Record<string, unknown>

const keys = generateKeyPairSync('ed25519')
const pub = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const liveGrant = (kinds: Kind[] = ['drag', 'type', 'key']) => ({
  id: 'gfix1', lead: 'lead-demo', taskId: 'task-1', sites: [{ host: 'localhost:5173', kinds }], reason: 'user okayed it', createdAt: Date.now() - 1000, expiresAt: Date.now() + HOUR
})

const tabText = (tabs: Tab[], executed: number) =>
  `\n\nTab Context:\n- Executed on tabId: ${executed}\n- Available tabs:\n` + tabs.map(([id, title, url]) => `  • tabId ${id}: "${title}" ("${url}")`).join('\n')
const call = (id: string, name: string, input: unknown): Entry => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const res = (id: string, content: unknown): Entry => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const look = (id: string, tabs: Tab[] = [[21, 'Dashboard', APP]]): Entry[] => [
  call(id, P + 'computer', { action: 'screenshot', tabId: 21 }),
  res(id, [{ type: 'text', text: 'Took a screenshot' }, { type: 'image' }, { type: 'text', text: tabText(tabs, 21) }])
]
const ids = (entries: Entry[]) =>
  entries.flatMap((e) => (e.message as { content: { type: string; id?: string; name?: string }[] }).content).filter((b) => b.type === 'tool_use' && b.name?.startsWith(P)).map((b) => b.id as string)
const lines = (entries: Entry[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n'

type Opts = { main?: Entry[]; helper?: Entry[]; agentId?: unknown; grants?: unknown[] }
function scene(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guardhelpers-'))
  const grantsFile = join(dir, 'standing.json')
  const body = JSON.stringify({ grants: o.grants ?? [liveGrant()] })
  writeFileSync(grantsFile, JSON.stringify({ body, sig: sign(null, Buffer.from(body), keys.privateKey).toString('base64') }))
  const transcript = join(dir, 'sess-1.jsonl')
  const main = o.main ?? look('m0')
  writeFileSync(transcript, lines(main))
  const helper = o.helper ?? []
  if (o.helper) {
    mkdirSync(join(dir, 'sess-1', 'subagents'), { recursive: true })
    writeFileSync(join(dir, 'sess-1', 'subagents', `agent-${AGENT}.jsonl`), lines(helper))
  }
  // The guard has seen every browser call in both transcripts, so only the helper rule can refuse.
  writeFileSync(seenFile(grantsFile, 'sess-1'), JSON.stringify({ ids: [...ids(main), ...ids(helper)] }))
  // The record of calls holds the same browser calls in the same order (a helper's marked), as a real guard run leaves it.
  writeCallsRecord(grantsFile, 'sess-1', [...browserCalls(main, P), ...browserCalls(helper, P, true)])
  const ctx = { lead: 'lead-demo', grantsFile, grantsKey: pub, transcript, sessionId: 'sess-1', toolUseId: 'tu-new', agentId: o.agentId }
  const run = (name: string, input: unknown) => decide({ tool_name: P + name, tool_input: input }, join(dir, 'approvals.json'), undefined, ctx)
  return { run }
}

const typeIn = (text: string, extra: Record<string, unknown> = {}) => ({ action: 'type', tabId: 21, text, action_summary: 'Types the code into the search box', ...extra })
const drag = (extra: Record<string, unknown> = {}) => ({ action: 'left_click_drag', tabId: 21, start_coordinate: [10, 20], coordinate: [60, 20], action_summary: 'Drags the chart to pan left', ...extra })
const key = { action: 'key', tabId: 21, text: 'Enter', action_summary: 'Presses a key in the search box' }

const refusedAsHelper = (d: { allow: boolean; grantWhy?: string; message?: string }, label = '') => {
  assert.equal(d.allow, false, label)
  assert.equal(d.grantWhy, 'helper', label)
  assert.match(String(d.message), /not honoured for a helper/, label)
  assert.match(String(d.message), /The lead should make this call itself/, label)
  assert.match(String(d.message), /approval key [0-9a-f]{16}/, label)
}

test('the same granted calls pass for the lead on its own clean look', () => {
  const s = scene()
  assert.deepEqual(s.run('computer', typeIn('ABC')), { allow: true, grant: 'gfix1' })
  assert.deepEqual(s.run('computer', drag()), { allow: true, grant: 'gfix1' })
  assert.deepEqual(s.run('computer', key), { allow: true, grant: 'gfix1' })
})

test("a helper's granted type, drag and key are refused even when the lead's transcript ties the tab", () => {
  const s = scene({ agentId: AGENT })
  refusedAsHelper(s.run('computer', typeIn('ABC')), 'type')
  refusedAsHelper(s.run('computer', drag()), 'drag')
  refusedAsHelper(s.run('computer', key), 'key')
})

test('a forged helper transcript with a clean look on the granted host is still refused', () => {
  // As if the lead or a sibling helper appended a screenshot result to this helper's transcript with a shell command.
  const s = scene({ agentId: AGENT, main: [call('m1', 'Agent', { description: 'Check rows', prompt: 'x' })], helper: look('forged1') })
  refusedAsHelper(s.run('computer', typeIn('ABC')), 'type')
  refusedAsHelper(s.run('computer', drag()), 'drag')
})

test('any agent id at all, even an odd one, means a helper: refused', () => {
  for (const id of ['', '../sess-1', 'x/y', 7]) refusedAsHelper(scene({ agentId: id }).run('computer', typeIn('ABC')), String(id))
})

test('a helper is refused on other hosts, account pages, risky summaries, scripts and uploads', () => {
  const on = (url: string) => scene({ agentId: AGENT, main: look('m0', [[21, 'Dashboard', url]]) })
  assert.equal(on('http://localhost:3000/board').run('computer', typeIn('ABC')).allow, false)
  assert.equal(on(APP.replace('board', 'login')).run('computer', typeIn('ABC')).allow, false)
  const s = scene({ agentId: AGENT })
  assert.equal(s.run('computer', drag({ action_summary: 'Deletes the saved layout' })).allow, false)
  for (const [name, input] of [['javascript_tool', { action: 'javascript_exec', tabId: 21, text: '1' }], ['file_upload', { tabId: 21, paths: ['a.txt'], ref: 'r1' }], ['upload_image', { tabId: 21, imageId: 'i1', ref: 'r1' }], ['form_input', { tabId: 21, ref: 'r3', value: 'ABC' }]] as const)
    assert.equal(s.run(name, input).allow, false, name)
})

test('the lead is still refused on other hosts, account pages, risky summaries, scripts and uploads, each with why', () => {
  const on = (url: string, title = 'Dashboard') => scene({ main: look('m0', [[21, title, url]]) })
  assert.equal(on('http://localhost:3000/board').run('computer', typeIn('ABC')).grantWhy, 'host')
  assert.equal(on('https://elsewhere.example/').run('computer', drag()).allow, false)
  for (const url of ['login', 'account', 'settings', 'billing'].map((p) => APP.replace('board', p))) {
    const d = on(url).run('computer', typeIn('ABC'))
    assert.equal(d.allow, false, url)
    assert.equal(d.grantWhy, 'page', url)
  }
  assert.equal(on(APP, 'Sign in').run('computer', typeIn('ABC')).grantWhy, 'page')
  const s = scene()
  for (const summary of ['Deletes the saved layout', 'Removes the alert', 'Pays the invoice'])
    assert.equal(s.run('computer', drag({ action_summary: summary })).grantWhy, 'content', summary)
  assert.equal(s.run('javascript_tool', { action: 'javascript_exec', tabId: 21, text: '1' }).allow, false)
  assert.equal(s.run('file_upload', { tabId: 21, paths: ['a.txt'], ref: 'r1' }).allow, false)
  assert.equal(s.run('upload_image', { tabId: 21, imageId: 'i1', ref: 'r1' }).allow, false)
  assert.equal(s.run('read_network_requests', { tabId: 21 }).grantWhy, 'kind')
})

test('another tool alongside the look, even in parallel, leaves the tab untied and says so', () => {
  const main = [...look('m0'), call('b1', 'Bash', { command: 'ls' }), res('b1', 'ok')]
  const d = scene({ main }).run('computer', typeIn('ABC'))
  assert.equal(d.allow, false)
  assert.equal(d.grantWhy, 'tie')
  assert.match(d.message, /another tool ran after the latest browser call/)
  assert.match(d.message, /not even in parallel/)
})

test('form_input is never covered, and the refusal says so and how to type instead', () => {
  const d = scene().run('form_input', { tabId: 21, ref: 'ref_3', value: 'ABC' })
  assert.equal(d.allow, false)
  assert.equal(d.grantWhy, 'tool')
  assert.match(d.message, /never covers form_input/)
  assert.match(d.message, /type action, one field at a time/)
})

test('typed text with tabs between fields is refused with a hint to type one field at a time', () => {
  const d = scene().run('computer', typeIn('ABC\t500\t1.25'))
  assert.equal(d.allow, false)
  assert.equal(d.grantWhy, 'content')
  assert.match(d.message, /tab or line break/)
  assert.match(d.message, /one field at a time/)
  assert.equal(scene().run('computer', typeIn('ABC\n')).grantWhy, 'content')
})

test('a host the grant does not name says so', () => {
  const d = scene({ main: look('m0', [[21, 'Dashboard', 'http://127.0.0.1:5173/board']]) }).run('computer', typeIn('ABC'))
  assert.equal(d.allow, false)
  assert.equal(d.grantWhy, 'host')
  assert.match(d.message, /not on this tab's site \(127\.0\.0\.1:5173\)/)
})

test('a lead or helper with no live grant gets no grant note', () => {
  for (const agentId of [undefined, AGENT]) {
    const d = scene({ grants: [], agentId }).run('computer', typeIn('ABC'))
    assert.equal(d.allow, false)
    assert.equal(d.grantWhy, undefined)
    assert.equal(d.hint, undefined)
  }
})

test('the refusal log line carries why the grant did not apply', () => {
  const event = { tool_name: P + 'form_input', tool_input: { tabId: 21, ref: 'ref_3', value: 'ABC' }, session_id: 'sess-1' }
  const rec = refusalRecord(event, { allow: false, key: 'ab'.repeat(8), reason: 'filling a form', grantWhy: 'helper' }, 'lead-demo')
  assert.equal(rec.grantWhy, 'helper')
  assert.equal(rec.lead, 'lead-demo')
  assert.equal(rec.session, 'sess-1')
  assert.deepEqual(rec.input, event.tool_input)
  assert.equal(refusalRecord(event, { allow: false, key: 'ab'.repeat(8), reason: 'r' }, 'lead-demo').grantWhy, undefined)
})
