import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, seenFile } from '../hooks/guard.mjs'
import { browserCalls, writeCallsRecord } from './guardFixtures.ts'

const P = 'mcp__claude-in-chrome__'
type Entry = Record<string, unknown>
type Block = { type: string; text?: string }
type Tab = [number, string, string]

const pub = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

const tabText = (tabs: Tab[], executed?: number) =>
  '\n\nTab Context:\n' + (executed === undefined ? '' : `- Executed on tabId: ${executed}\n`) + '- Available tabs:\n' +
  tabs.map(([id, title, url]) => `  • tabId ${id}: "${title}" ("${url}")`).join('\n')
const toolUse = (id: string, name: string, input: unknown): Entry => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: P + name, input }] } })
const result = (id: string, blocks: Block[]): Entry => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: blocks }] } })

/** The lead opens tab 11 (unless `create` is false), then takes a screenshot that shows it at `url`. */
function scene(url: string, create = true) {
  const tabs: Tab[] = [[11, 'App', url]]
  const list: Entry[] = []
  const text = (t: string) => ({ type: 'text', text: t })
  if (create) list.push(toolUse('c1', 'tabs_create_mcp', {}), result('c1', [text('Created new tab. Tab ID: 11'), text(tabText(tabs, 11))]))
  else list.push(toolUse('c1', 'tabs_context_mcp', {}), result('c1', [text('Tabs'), text(tabText(tabs))]))
  list.push(toolUse('t1', 'computer', { action: 'screenshot', tabId: 11 }), result('t1', [text('Took a screenshot'), text(tabText(tabs, 11))]))
  const dir = mkdtempSync(join(tmpdir(), 'guardlocalbrowser-'))
  const grantsFile = join(dir, 'g.json')
  const transcript = join(dir, 'transcript.jsonl')
  writeFileSync(transcript, list.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const calls = browserCalls(list, P)
  writeFileSync(seenFile(grantsFile, 's1'), JSON.stringify({ ids: calls.map((c) => c.id) }))
  writeCallsRecord(grantsFile, 's1', calls)
  const ctx = { lead: 'lead-foo', grantsFile, grantsKey: pub, transcript, sessionId: 's1', toolUseId: 'tu-new' }
  const approvals = join(dir, 'approvals.json')
  return (name: string, input: unknown) => decide({ tool_name: P + name, tool_input: input }, approvals, undefined, ctx)
}

const LOCAL = 'http://localhost:5173/board'
const click = (summary: string, tabId = 11) => ({ action: 'left_click', tabId, coordinate: [5, 5], action_summary: summary })
const key = (text: string, repeat?: number) => ({ action: 'key', tabId: 11, text, ...(repeat === undefined ? {} : { repeat }), action_summary: 'Moves focus' })

const HARMLESS = ['Click the Cancel button', 'Close the dialog', 'Dismiss the toast', 'Skip intro']
const STILL_ASK = ['Closes the SPY position', 'Cancel the order', 'Cancel subscription', 'Close account']

test('local tab: a Cancel, Close, Dismiss or Skip click runs', () => {
  const run = scene(LOCAL)
  for (const s of HARMLESS) assert.deepEqual(run('computer', click(s)), { allow: true }, s)
})

test('local tab: a click that closes or cancels a position, order, subscription or account asks', () => {
  const run = scene(LOCAL)
  for (const s of STILL_ASK) assert.equal(run('computer', click(s)).allow, false, s)
})

test('a Cancel click on another site asks', () => {
  assert.equal(scene('https://example.com/board')('computer', click('Click the Cancel button')).allow, false)
})

test('a Cancel click on a tab the guard cannot tie to a site asks', () => {
  assert.equal(scene(LOCAL)('computer', click('Click the Cancel button', 99)).allow, false)
})

test('closing a position, order, account or subscription asks on another site too; a plain Close runs', () => {
  const run = scene('https://example.com/board')
  for (const s of ['Close account', 'Closes the SPY position']) assert.equal(run('computer', click(s)).allow, false, s)
  for (const s of ['Close', 'Close the dialog', 'Exit fullscreen']) assert.deepEqual(run('computer', click(s)), { allow: true }, s)
  const local = scene(LOCAL)
  for (const s of ['Close', 'Close the dialog']) assert.deepEqual(local('computer', click(s)), { allow: true }, s)
})

test('closing, exiting, flattening or selling a position asks on another site, in any spelling', () => {
  const run = scene('https://example.com/board')
  for (const s of ['Close-position button', 'close_position', 'Close all open BTC short positions', 'Exit position', 'Flatten position', 'Sell 10 SPY'])
    assert.equal(run('computer', click(s)).allow, false, s)
})

test('a long summary of underscores after close or exit is judged quickly (no regex backtracking blow-up)', () => {
  const run = scene('https://example.com/board')
  for (const s of ['close' + '_'.repeat(3000) + '!', 'Close' + '_a'.repeat(1500) + '!', 'exiting' + '__x'.repeat(1000) + '!']) {
    const t = Date.now()
    run('computer', click(s))
    assert.ok(Date.now() - t < 500, `${s.slice(0, 12)}... took ${Date.now() - t} ms`)
  }
  assert.equal(run('computer', click('close a_b c d e position')).allow, false)
})

test('an underscore-joined summary of six or more words before position asks on another site', () => {
  const run = scene('https://example.com/board')
  for (const s of ['Close BTC_USD_PERP_long_1x_v2 position', 'Exit BTC_USD_PERP_long_1x_v2 position'])
    assert.equal(run('computer', click(s)).allow, false, s)
})

test('local tab: a localhost tab the lead did not create still asks for these clicks', () => {
  const run = scene(LOCAL, false)
  for (const s of ['Click the Cancel button']) assert.equal(run('computer', click(s)).allow, false, s)
})

test('local tab: screenshot, page read, console read and network read run', () => {
  const run = scene(LOCAL)
  assert.deepEqual(run('computer', { action: 'screenshot', tabId: 11 }), { allow: true })
  assert.deepEqual(run('get_page_text', { tabId: 11 }), { allow: true })
  assert.deepEqual(run('read_page', { tabId: 11 }), { allow: true })
  assert.deepEqual(run('read_console_messages', { tabId: 11 }), { allow: true })
  assert.deepEqual(run('read_network_requests', { tabId: 11 }), { allow: true })
})

test('local tab: Tab and shift+Tab with repeat 2 to 10 run; repeat 11 asks', () => {
  const run = scene(LOCAL)
  for (const k of ['Tab', 'shift+Tab', 'tab'])
    for (const r of [2, 5, 10]) assert.deepEqual(run('computer', key(k, r)), { allow: true }, `${k} x${r}`)
  for (const k of ['Tab', 'shift+Tab']) assert.equal(run('computer', key(k, 11)).allow, false, `${k} x11`)
  assert.equal(run('computer', key('ctrl+Tab', 3)).allow, false)
  assert.equal(run('computer', key('Tab Tab', 3)).allow, false)
})

test('Tab with a repeat on another site, or a tab the lead did not create, asks', () => {
  assert.equal(scene('https://example.com/board')('computer', key('Tab', 3)).allow, false)
  assert.equal(scene(LOCAL, false)('computer', key('Tab', 3)).allow, false)
})

test('local tab: other keys keep their single-press rule', () => {
  const run = scene(LOCAL)
  assert.equal(run('computer', key('Escape', 3)).allow, false)
  assert.equal(run('computer', key('ArrowDown', 3)).allow, false)
  assert.equal(run('computer', key('Enter')).allow, false)
  assert.equal(run('computer', key('Delete')).allow, false)
  assert.equal(run('computer', key('ctrl+a')).allow, false)
})

test('local tab: javascript_exec asks', () => {
  assert.equal(scene(LOCAL)('javascript_exec', { tabId: 11, text: '1' }).allow, false)
})
