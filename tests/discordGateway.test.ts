import test from 'node:test'
import assert from 'node:assert/strict'
import { Gateway, type GatewayMessage, type GatewayStatus, type SocketLike } from '../src/main/discordGateway.ts'

const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'

class FakeSocket implements SocketLike {
  sent: any[] = []
  closed: number | null | undefined = undefined
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  url: string
  constructor(url: string) { this.url = url }
  send(data: string): void { this.sent.push(JSON.parse(data)) }
  close(code?: number): void { this.closed = code ?? null }
  recv(frame: unknown): void { this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) }) }
  drop(code: number): void { this.onclose?.({ code }) }
}

function rig(opts: { token?: () => string | null; onMessage?: (m: GatewayMessage) => void } = {}) {
  const sockets: FakeSocket[] = []
  const messages: GatewayMessage[] = []
  const statuses: GatewayStatus[] = []
  const timers = new Map<number, { fn: () => void; at: number }>()
  let id = 0
  let clock = 0
  const gw = new Gateway({
    token: opts.token ?? (() => TOKEN),
    onMessage: opts.onMessage ?? ((m) => { messages.push(m) }),
    onStatus: (s) => statuses.push(s),
    socket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s },
    now: () => clock,
    setTimer: (fn, ms) => { const t = ++id; timers.set(t, { fn, at: clock + ms }); return t },
    clearTimer: (t) => { timers.delete(t as number) },
    random: () => 0.5
  })
  /** Runs the earliest timer; returns the delay it waited. */
  const fire = (): number => {
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    assert.ok(next, 'a timer is pending')
    timers.delete(next[0])
    const waited = next[1].at - clock
    clock = next[1].at
    next[1].fn()
    return waited
  }
  const hello = (s: FakeSocket, ms = 40_000): void => s.recv({ op: 10, d: { heartbeat_interval: ms } })
  const ready = (s: FakeSocket, seq = 1): void => s.recv({ op: 0, s: seq, t: 'READY', d: { session_id: 'sess1', resume_gateway_url: 'wss://gateway-us-east1-b.discord.gg' } })
  return { gw, sockets, messages, statuses, timers, fire, hello, ready }
}

const msg = (o: Record<string, unknown> = {}, s = 5) => ({ op: 0, s, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: 'c1', author: { id: 'u1' }, content: 'hi', type: 0, ...o } })

test('connects to the v10 JSON URL and identifies with the DM intent only', () => {
  const r = rig()
  r.gw.start()
  assert.equal(r.sockets[0].url, 'wss://gateway.discord.gg/?v=10&encoding=json')
  assert.equal(r.gw.status().state, 'connecting')
  r.hello(r.sockets[0])
  const id = r.sockets[0].sent[0]
  assert.equal(id.op, 2)
  assert.equal(id.d.intents, 4096)
  assert.deepEqual(id.d.properties, { os: 'windows', browser: 'jarvis', device: 'jarvis' })
  assert.equal(id.d.token, TOKEN)
  assert.equal(JSON.stringify(r.sockets[0].sent.slice(1)).includes(TOKEN), false)
})

test('heartbeats after interval*random, carries the last seq, and repeats each interval', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0], 40_000)
  assert.equal(r.fire(), 20_000)
  assert.deepEqual(r.sockets[0].sent[1], { op: 1, d: null })
  r.sockets[0].recv({ op: 11 })
  r.ready(r.sockets[0], 7)
  assert.equal(r.fire(), 40_000)
  assert.deepEqual(r.sockets[0].sent[2], { op: 1, d: 7 })
  assert.equal(r.gw.status().state, 'ready')
})

test('op 1 from Discord gets an immediate heartbeat', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0], 3)
  r.sockets[0].recv({ op: 1 })
  assert.deepEqual(r.sockets[0].sent[1], { op: 1, d: 3 })
})

test('a missing ack is a zombie: close and resume on the resume URL', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0], 4)
  r.fire() // first beat, never acked
  r.fire() // second beat finds no ack
  assert.notEqual(r.sockets[0].closed, undefined)
  assert.notEqual(r.sockets[0].closed, 1000)
  r.fire() // reconnect timer
  assert.equal(r.sockets.length, 2)
  assert.equal(r.sockets[1].url, 'wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json')
  r.hello(r.sockets[1])
  assert.deepEqual(r.sockets[1].sent[0], { op: 6, d: { token: TOKEN, session_id: 'sess1', seq: 4 } })
})

test('op 7 reconnects and resumes', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0], 2)
  r.sockets[0].recv({ op: 7, d: null })
  r.fire()
  assert.equal(r.sockets.length, 2)
  r.hello(r.sockets[1])
  assert.equal(r.sockets[1].sent[0].op, 6)
  assert.equal(r.sockets[1].sent[0].d.seq, 2)
})

test('op 9 with d true resumes; with d false identifies afresh after 1-5 s', () => {
  const a = rig()
  a.gw.start()
  a.hello(a.sockets[0])
  a.ready(a.sockets[0], 2)
  a.sockets[0].recv({ op: 9, d: true })
  a.fire()
  a.hello(a.sockets[1])
  assert.equal(a.sockets[1].sent[0].op, 6)

  const b = rig()
  b.gw.start()
  b.hello(b.sockets[0])
  b.ready(b.sockets[0], 2)
  b.sockets[0].recv({ op: 9, d: false })
  const waited = b.fire()
  assert.ok(waited >= 1000 && waited <= 5000, `waited ${waited}`)
  assert.equal(b.sockets[1].url, 'wss://gateway.discord.gg/?v=10&encoding=json')
  b.hello(b.sockets[1])
  assert.equal(b.sockets[1].sent[0].op, 2)
})

test('MESSAGE_CREATE is parsed; guild messages still arrive with guildId', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  r.sockets[0].recv(msg())
  r.sockets[0].recv(msg({ id: 'm2', guild_id: 'g1', author: { id: 'u2', bot: true }, content: 'x'.repeat(5000), type: 19 }))
  assert.deepEqual(r.messages[0], { id: 'm1', channelId: 'c1', authorId: 'u1', authorBot: false, guildId: null, content: 'hi', type: 0 })
  assert.equal(r.messages[1].guildId, 'g1')
  assert.equal(r.messages[1].authorBot, true)
  assert.equal(r.messages[1].content.length, 4000)
  assert.equal(r.messages[1].type, 19)
})

test('malformed messages and frames are dropped', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  const bad: Record<string, unknown>[] = [
    { id: 5 }, { id: '' }, { channel_id: null }, { author: 'u1' }, { author: {} }, { author: { id: 'u1', bot: 'yes' } },
    { content: 12 }, { content: undefined }, { type: '0' }, { type: 1.5 }, { guild_id: 7 }
  ]
  bad.forEach((o, i) => r.sockets[0].recv(msg({ id: `b${i}`, ...o }, 10 + i)))
  r.sockets[0].recv({ op: 0, s: 51, t: 'MESSAGE_CREATE', d: null })
  r.sockets[0].recv('not json{')
  r.sockets[0].recv(new Uint8Array(4) as unknown as string)
  r.sockets[0].onmessage?.({ data: 'x'.repeat(1_000_001) })
  r.sockets[0].recv({ op: 0, s: 60, t: 'TYPING_START', d: {} })
  assert.equal(r.messages.length, 0)
  assert.equal(r.gw.status().state, 'ready')
})

test('a replay after resume does not deliver a message twice', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  r.sockets[0].recv(msg())
  r.sockets[0].recv({ op: 7 })
  r.fire()
  r.hello(r.sockets[1])
  r.sockets[1].recv(msg())
  r.sockets[1].recv({ op: 0, s: 6, t: 'RESUMED', d: {} })
  r.sockets[1].recv(msg({ id: 'm2' }, 7))
  assert.deepEqual(r.messages.map((m) => m.id), ['m1', 'm2'])
})

test('dedupe memory is bounded to the most recent ids', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  for (let i = 0; i < 300; i++) r.sockets[0].recv(msg({ id: `n${i}` }, 10 + i))
  r.sockets[0].recv(msg({ id: 'n299' }, 400))
  r.sockets[0].recv(msg({ id: 'n0' }, 401))
  assert.equal(r.messages.length, 301)
})

test('4004 means token-refused with no reconnect; other fatal codes are errors', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.sockets[0].drop(4004)
  assert.equal(r.gw.status().state, 'token-refused')
  assert.equal(r.gw.running(), false)
  assert.equal(r.timers.size, 0)
  assert.equal(r.sockets.length, 1)
  for (const code of [4010, 4011, 4012, 4013, 4014]) {
    const x = rig()
    x.gw.start()
    x.sockets[0].drop(code)
    assert.equal(x.gw.status().state, 'error')
    assert.equal(x.timers.size, 0)
  }
})

test('an unreadable token stops with a fixed sentence', () => {
  const r = rig({ token: () => null })
  r.gw.start()
  assert.equal(r.sockets.length, 0)
  assert.deepEqual(r.gw.status(), { state: 'error', reason: "The saved token can't be read." })
  assert.equal(r.gw.running(), false)
})

test('reconnect backoff grows with jitter and resets after READY', () => {
  const r = rig()
  r.gw.start()
  const waits: number[] = []
  for (let i = 0; i < 6; i++) {
    r.sockets[i].drop(1006)
    assert.equal(r.gw.status().state, 'retrying')
    waits.push(r.fire())
  }
  assert.deepEqual(waits, [1000, 5000, 30_000, 120_000, 600_000, 600_000])
  r.hello(r.sockets[6])
  r.ready(r.sockets[6])
  r.sockets[6].drop(1006)
  assert.equal(r.fire(), 1000)
})

test('a close that voids the session leads to a fresh identify', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  r.sockets[0].drop(4009)
  r.fire()
  assert.equal(r.sockets[1].url, 'wss://gateway.discord.gg/?v=10&encoding=json')
  r.hello(r.sockets[1])
  assert.equal(r.sockets[1].sent[0].op, 2)
})

test('stop() silences timers and the socket, including stale sockets after a reconnect', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  r.sockets[0].recv({ op: 7 })
  r.fire()
  const old = r.sockets[0]
  const cur = r.sockets[1]
  old.recv(msg({ id: 'stale' }, 9)) // callbacks were detached from the old socket
  assert.equal(r.messages.length, 0)
  r.hello(cur)
  r.gw.stop()
  assert.equal(r.gw.running(), false)
  assert.equal(r.gw.status().state, 'off')
  assert.equal(r.timers.size, 0)
  assert.notEqual(cur.closed, undefined)
  cur.recv(msg())
  cur.drop(1006)
  assert.equal(r.messages.length, 0)
  assert.equal(r.timers.size, 0)
  assert.equal(r.sockets.length, 2)
})

test('a throwing onMessage does not break the loop', () => {
  let n = 0
  const r = rig({ onMessage: () => { n++; throw new Error('boom') } })
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  r.sockets[0].recv(msg())
  r.sockets[0].recv(msg({ id: 'm2' }, 6))
  assert.equal(n, 2)
  assert.equal(r.gw.status().state, 'ready')
  r.sockets[0].recv({ op: 1 })
  assert.equal(r.sockets[0].sent.at(-1).op, 1)
})

test('the token never appears in any status', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.ready(r.sockets[0])
  r.sockets[0].recv(msg({ content: TOKEN }))
  r.sockets[0].drop(1006)
  r.fire()
  r.sockets[1].drop(4004)
  assert.ok(r.statuses.length >= 4)
  assert.equal(JSON.stringify(r.statuses).includes(TOKEN), false)
  assert.equal(JSON.stringify(r.gw.status()).includes('BBBBBB'), false)
})

test('a throwing socket factory or status listener does not escape', () => {
  const g = new Gateway({ token: () => TOKEN, onMessage: () => undefined, onStatus: () => { throw new Error('x') }, socket: () => { throw new Error('x') }, setTimer: () => 1, clearTimer: () => undefined })
  assert.doesNotThrow(() => { g.start(); g.stop(); g.stop() })
})

test('repeated op 9 uses a growing backoff with a 1 to 5 s minimum', () => {
  const r = rig()
  r.gw.start()
  const waits: number[] = []
  for (let i = 0; i < 3; i++) {
    r.hello(r.sockets[i])
    r.sockets[i].recv({ op: 9, d: false })
    waits.push(r.fire())
  }
  assert.ok(waits.every((w) => w >= 1000), `waits ${waits}`)
  assert.ok(waits[1] > 3000 && waits[2] > 20_000, `waits ${waits}`)
  assert.ok(waits[2] > waits[0])
})

test('a resume_gateway_url that is not a Discord host is ignored', () => {
  const r = rig()
  r.gw.start()
  r.hello(r.sockets[0])
  r.sockets[0].recv({ op: 0, s: 1, t: 'READY', d: { session_id: 's1', resume_gateway_url: 'wss://evil.example.com' } })
  r.sockets[0].recv({ op: 7 })
  r.fire()
  assert.equal(r.sockets[1].url, 'wss://gateway.discord.gg/?v=10&encoding=json')
})
