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
const toolUse = (id: string, name: string, input: unknown, extra: Entry = {}): Entry => ({ type: 'assistant', ...extra, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: P + name, input }] } })
const result = (id: string, blocks: Block[], extra: Entry = {}): Entry => ({ type: 'user', ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: blocks }] } })

type Opts = { create?: boolean; title?: string; sidechain?: boolean; ctx?: Record<string, unknown>; tab?: number; createBlocks?: string[]; recordC1?: { n?: string; h?: 1 } }

/** The lead opens tab 11 (unless `create` is false), then takes a screenshot that shows it at `url`. */
function entries(url: string, o: Opts): Entry[] {
  const tab = o.tab ?? 11
  const tabs: Tab[] = [[tab, o.title ?? 'App', url]]
  const side = o.sidechain ? { isSidechain: true } : {}
  const out: Entry[] = []
  const blocks = (o.createBlocks ?? [`Created new tab. Tab ID: ${tab}`, tabText(tabs, tab)]).map((text) => ({ type: 'text', text }))
  if (o.create !== false) out.push(toolUse('c1', 'tabs_create_mcp', {}, side), result('c1', blocks, side))
  else out.push(toolUse('c1', 'tabs_context_mcp', {}), result('c1', [{ type: 'text', text: 'Tabs' }, { type: 'text', text: tabText(tabs) }]))
  out.push(toolUse('t1', 'computer', { action: 'screenshot', tabId: tab }), result('t1', [{ type: 'text', text: 'Took a screenshot' }, { type: 'text', text: tabText(tabs, tab) }]))
  return out
}

function scene(url: string, o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guardlocal-'))
  const grantsFile = join(dir, 'g.json')
  const transcript = join(dir, 'transcript.jsonl')
  const list = entries(url, o)
  writeFileSync(transcript, list.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const calls = browserCalls(list, P).map((c) => (c.id === 'c1' && o.recordC1 ? { ...c, ...o.recordC1 } : c))
  writeFileSync(seenFile(grantsFile, 's1'), JSON.stringify({ ids: calls.map((c) => c.id) }))
  writeCallsRecord(grantsFile, 's1', calls)
  const ctx = { lead: 'lead-foo', grantsFile, grantsKey: pub, transcript, sessionId: 's1', toolUseId: 'tu-new', ...o.ctx }
  const approvals = join(dir, 'approvals.json')
  return (name: string, input: unknown) => decide({ tool_name: P + name, tool_input: input }, approvals, undefined, ctx)
}

const drag = { action: 'left_click_drag', tabId: 11, start_coordinate: [1, 2], coordinate: [3, 4], action_summary: 'Moves the card to Done' }
const click = (summary?: string) => ({ action: 'left_click', tabId: 11, coordinate: [5, 5], ...(summary === undefined ? {} : { action_summary: summary }) })
const typeIn = { action: 'type', tabId: 11, text: 'hello', action_summary: 'Types a title' }
const LOCALS = ['http://localhost:5173/board', 'http://127.0.0.1:8080/board']

test('on a tab the lead opened on localhost or 127.0.0.1 a drag, a network read and a Delete click run', () => {
  for (const url of LOCALS) {
    const run = scene(url)
    assert.deepEqual(run('computer', drag), { allow: true }, url)
    assert.deepEqual(run('read_network_requests', { tabId: 11 }), { allow: true }, url)
    assert.deepEqual(run('computer', click('Delete row')), { allow: true }, url)
    assert.deepEqual(run('computer', click('Close the dialog')), { allow: true }, url)
  }
})

test('the same actions on another site still ask', () => {
  const run = scene('https://example.com/board')
  assert.equal(run('computer', drag).allow, false)
  assert.equal(run('read_network_requests', { tabId: 11 }).allow, false)
  assert.equal(run('computer', click('Delete row')).allow, false)
})

test('look-alike hosts still ask', () => {
  for (const url of ['http://localhost.example.com/b', 'http://127.0.0.2:8080/b', 'http://[::1]:8080/b', 'http://127.0.0.1.example.com/b', 'https://notlocalhost/b'])
    assert.equal(scene(url)('computer', drag).allow, false, url)
})

test('a localhost tab the lead did not create still asks', () => {
  const run = scene(LOCALS[0], { create: false })
  assert.equal(run('computer', drag).allow, false)
  assert.equal(run('read_network_requests', { tabId: 11 }).allow, false)
  assert.equal(run('computer', click('Delete row')).allow, false)
})

test('a tab create in a helper (sidechain) entry does not count', () => {
  assert.equal(scene(LOCALS[0], { sidechain: true })('computer', drag).allow, false)
})

test('a create the guard never saw does not count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guardlocal-'))
  const grantsFile = join(dir, 'g.json')
  const transcript = join(dir, 'transcript.jsonl')
  writeFileSync(transcript, entries(LOCALS[0], {}).map((e) => JSON.stringify(e)).join('\n') + '\n')
  writeFileSync(seenFile(grantsFile, 's1'), JSON.stringify({ ids: ['t1'] }))
  writeCallsRecord(grantsFile, 's1', [{ id: 't1', n: P + 'computer' }])
  const ctx = { lead: 'lead-foo', grantsFile, grantsKey: pub, transcript, sessionId: 's1', toolUseId: 'tu-new' }
  assert.equal(decide({ tool_name: P + 'computer', tool_input: drag }, join(dir, 'a.json'), undefined, ctx).allow, false)
})

test('a created-tab line under a call the guard recorded as another tool, or as a helper call, does not count', () => {
  assert.equal(scene(LOCALS[0], { recordC1: { n: P + 'get_page_text' } })('computer', drag).allow, false)
  assert.equal(scene(LOCALS[0], { recordC1: { n: P + 'computer' } })('computer', click('Delete row')).allow, false)
  assert.equal(scene(LOCALS[0], { recordC1: { h: 1 } })('computer', drag).allow, false)
  assert.deepEqual(scene(LOCALS[0], { recordC1: { n: P + 'tabs_create_mcp' } })('computer', drag), { allow: true })
})

test('a helper call still asks', () => {
  const run = scene(LOCALS[0], { ctx: { agentId: 'helper-1' } })
  assert.equal(run('computer', drag).allow, false)
  assert.equal(run('read_network_requests', { tabId: 11 }).allow, false)
  assert.equal(run('computer', click('Delete row')).allow, false)
})

test('typing, form_input, scripts and risky keys on the local tab still ask', () => {
  const run = scene(LOCALS[0])
  assert.equal(run('computer', typeIn).allow, false)
  assert.equal(run('form_input', { tabId: 11, ref: 'ref_1', value: 'x' }).allow, false)
  assert.equal(run('javascript_tool', { tabId: 11, text: '1' }).allow, false)
  assert.equal(run('computer', { action: 'key', tabId: 11, text: 'ctrl+v', action_summary: 'Pastes' }).allow, false)
  assert.equal(run('file_upload', { tabId: 11, paths: ['a.txt'], ref: 'ref_1' }).allow, false)
})

test('clicks about money, sending or accounts still ask; a click with no summary asks', () => {
  const run = scene(LOCALS[0])
  for (const s of ['Place order', 'Pay', 'Send', 'Sends the message', 'Buy now', 'Checkout', 'Checking out', 'Checks out', 'Sign in', 'Log in', 'Submit the form', 'Subscribe', 'Share it', 'Publish the post', 'Transfer funds', 'Enter password', 'Add to cart', 'Donate'])
    assert.equal(run('computer', click(s)).allow, false, s)
  assert.equal(run('computer', click()).allow, false)
  assert.equal(run('computer', click('  ')).allow, false)
})

test('a local click on a trial, plan, cart, bag or basket asks; Delete, Remove, Cancel and Confirm still run', () => {
  const run = scene(LOCALS[0])
  for (const s of ['Start the free trial', 'Add to bag', 'Add it to the basket', 'Starts a plan', 'Start a subscription', 'Go to payment', 'Make an offer'])
    assert.equal(run('computer', click(s)).allow, false, s)
  for (const s of ['Delete item', 'Remove the row', 'Cancel the edit', 'Confirm the dialog', 'Revoke the token'])
    assert.deepEqual(run('computer', click(s)), { allow: true }, s)
})

test('every wording RISKY_EFFECT asks about, bar delete-style words, also asks on a local click', () => {
  const run = scene(LOCALS[0])
  const asks = ['Purchase', 'Buys it', 'Bought', 'Pays', 'Paid', 'Check out', 'Places the order', 'Orders now', 'Preorder', 'Bids', 'Makes an offer', 'Donates', 'Add to my cart', 'Upgrade', 'Downgrade', 'Billing', 'Sending', 'Posted', 'Publishes', 'Sign up', 'Log in', 'Register', 'Password', 'Transfers', 'Withdraws', 'Authorizes', 'Completes the payment', 'Makes a purchase', 'Starts the subscription', 'Starts a free trial', 'Unsubscribe', 'Invites a user']
  for (const s of asks) assert.equal(run('computer', click(s)).allow, false, s)
})

test('a batch of local drags runs; one mixed with a type, a later click or another tab asks', () => {
  const run = scene(LOCALS[0])
  const b = (actions: { name: string; input: unknown }[]) => run('browser_batch', { actions })
  assert.deepEqual(b([{ name: 'computer', input: drag }, { name: 'computer', input: { ...drag, start_coordinate: [7, 8] } }]), { allow: true })
  assert.deepEqual(b([{ name: 'computer', input: drag }, { name: 'read_network_requests', input: { tabId: 11 } }]), { allow: true })
  assert.equal(b([{ name: 'computer', input: drag }, { name: 'computer', input: typeIn }]).allow, false)
  assert.equal(b([{ name: 'computer', input: click('Delete row') }, { name: 'computer', input: drag }]).allow, false)
  assert.equal(b([{ name: 'computer', input: drag }, { name: 'computer', input: click('Place order') }]).allow, false)
  assert.equal(b([{ name: 'computer', input: drag }, { name: 'computer', input: { ...drag, tabId: 12 } }]).allow, false)
})

test('a drag that moves needs a summary that names no payment, sending or sign-in', () => {
  const run = scene(LOCALS[0])
  const { action_summary: _s, ...bare } = drag
  assert.equal(run('computer', bare).allow, false)
  assert.equal(run('computer', { ...drag, action_summary: '  ' }).allow, false)
  for (const s of ['Place order', 'Sends the card', 'Submit the form', 'Pay'])
    assert.equal(run('computer', { ...drag, action_summary: s }).allow, false, s)
  assert.equal(run('computer', { ...bare, start_coordinate: [1, 2], coordinate: [1, 2] }).allow, false)
  assert.equal(run('browser_batch', { actions: [{ name: 'computer', input: bare }] }).allow, false)
  assert.equal(run('browser_batch', { actions: [{ name: 'computer', input: { ...drag, action_summary: 'Place order' } }] }).allow, false)
})

test('a tab id counts only from the first line of the first text block, alone in the result', () => {
  const url = LOCALS[0]
  const asks = (createBlocks: string[]) => scene(url, { tab: 12, createBlocks })('computer', { ...drag, tabId: 12 }).allow === false
  assert.ok(asks(['Created new tab. Tab ID: 11\nTab ID: 12']), 'second id on a later line')
  assert.ok(asks(['Created new tab. Tab ID: 11\nCreated new tab. Tab ID: 12']), 'two ids')
  assert.ok(asks(['Created new tab. Tab ID: 12\nCreated new tab. Tab ID: 13']), 'first is right but another id follows')
  assert.ok(asks(['Hello\nCreated new tab. Tab ID: 12']), 'id not on the first line')
  assert.ok(asks(['Created new tab. Tab ID: 11', 'Created new tab. Tab ID: 12']), 'id in a later block')
  assert.ok(asks(['Tab ID: 12']), 'no Created prefix')
  assert.ok(asks([]), 'no text')
  assert.equal(scene(url, { tab: 12, createBlocks: ['Created new tab. Tab ID: 12\n\nTab Context:'] })('computer', { ...drag, tabId: 12 }).allow, true)
})

test('a tab whose page tabSite refuses still asks', () => {
  assert.equal(scene('http://localhost:5173/login')('computer', drag).allow, false)
  assert.equal(scene('http://localhost:5173/board', { title: 'Sign in' })('computer', drag).allow, false)
  assert.equal(scene('http://localhost:5173/board')('computer', { ...drag, tabId: 99 }).allow, false)
  assert.equal(scene('http://localhost:5173/board', { ctx: { transcript: undefined } })('computer', drag).allow, false)
})
