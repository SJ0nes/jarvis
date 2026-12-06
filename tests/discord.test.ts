import test from 'node:test'
import assert from 'node:assert/strict'
import { DiscordError, discordDecisionAllowed, formatBatch, httpsTransport, INBOX_YES_DISCORD_REPLY, inboxOnlyYes, isApprovalQuestion, MERGE_DISCORD_REPLY, Notifier, plain, type DiscordItem, type DiscordStatus, type Transport } from '../src/main/discord.ts'

const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
const USER = '111111111111111111'
// A made-up key-shaped string, built from parts so the repo's secrets check does not mistake the fixture for a credential.
const FAKE_KEY = ['sk', 'ant', 'api03', 'abcdefghijklmnop'].join('-')

const q = (o: Partial<Extract<DiscordItem, { kind: 'question' }>> = {}): DiscordItem => ({ kind: 'question', id: 'i1', project: 'alpha', urgency: 'now', question: 'Ship it?', options: ['yes', 'no'], approval: false, ...o })
const fin = (o: { project?: string; outcome?: string } = {}): DiscordItem => ({ kind: 'finished', project: 'alpha', outcome: 'all done', ...o })

// ---- plain ----

test('plain drops fenced code, keeps inline words, and collapses whitespace', () => {
  assert.equal(plain('before ```js\nconst a = 1\n``` after', 100), 'before (code left out) after')
  assert.equal(plain('run `npm test` now', 100), 'run (code left out) now')
  assert.equal(plain('a lone `tick stays out', 100), 'a lone tick stays out')
  assert.equal(plain('a\n\n b\t\tc', 100), 'a b c')
  assert.equal(plain('open ```never closed', 100), 'open (code left out)')
})

test('plain strips control and invisible characters', () => {
  assert.equal(plain('a\u0007b​c‮d', 100), 'a bcd')
})

test('plain hides secret-looking strings', () => {
  const cases = [
    TOKEN,
    FAKE_KEY,
    'ghp_abcdefghijklmnopqrstuvwx',
    'gho_abcdefghijklmnopqrstuvwx',
    'xoxb-1234567890-abcdefgh',
    'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4',
    'a'.repeat(32),
    'deadbeef'.repeat(8),
    'token=abc123',
    'password=hunter2',
    'secret=shh',
    'API_KEY=xyz'
  ]
  for (const c of cases) {
    const out = plain(`please use ${c} for it`, 200)
    assert.ok(out.includes('[hidden]'), c)
    assert.ok(!out.includes(c.split('=').pop() as string), c)
  }
  assert.equal(plain(`use ${FAKE_KEY} now`, 100), 'use [hidden] now')
})

test('plain leaves ordinary text alone', () => {
  assert.equal(plain('Fixed the login page for the library, 3 tests added.', 100), 'Fixed the login page for the library, 3 tests added.')
})

test('plain removes everyone, here and user mentions', () => {
  assert.equal(plain('hi @everyone and @here and <@111111111111111111> and <@&222> ok', 100), 'hi and and and ok')
})

test('plain truncates with an ellipsis, after hiding secrets', () => {
  assert.equal(plain('abcdefghij', 5), 'abcd…')
  assert.equal(plain('abc', 5), 'abc')
  assert.equal(plain('x'.repeat(10) + ' ' + TOKEN, 14), 'xxxxxxxxxx [h…')
})

// ---- formatBatch ----

test('one question reads on one line with options and the inbox id', () => {
  assert.equal(formatBatch([q({ options: ['a', 'b', 'c'] })]), 'Jarvis: [now] alpha: Ship it? — reply options: a / b / c (inbox id i1)')
})

test('a question with no options leaves the options part out', () => {
  assert.equal(formatBatch([q({ options: [] })]), 'Jarvis: [now] alpha: Ship it? (inbox id i1)')
})

test('an approval never carries the question text', () => {
  const out = formatBatch([q({ approval: true, question: `run rm -rf build with key ${FAKE_KEY}`, options: ['yes'] })])
  assert.equal(out, 'Jarvis: [now] alpha: an approval is waiting for your yes in the Jarvis inbox (inbox id i1).')
  assert.ok(!out.includes('rm -rf'))
})

test('finished and away lines, several items get a count and one line each', () => {
  const out = formatBatch([fin(), { kind: 'away', summary: 'two tasks finished' }, q()])
  assert.deepEqual(out.split('\n'), [
    'Jarvis: 3 updates',
    'Done: alpha: all done',
    'While you were away: two tasks finished',
    '[now] alpha: Ship it? — reply options: yes / no (inbox id i1)'
  ])
})

test('a stall line is cleaned and cut like the rest', () => {
  assert.equal(formatBatch([{ kind: 'stalled', summary: `nothing for 5 min, token=abc123 @everyone` }]), 'Jarvis: Work has stalled: nothing for 5 min, token=[hidden]')
  const long = formatBatch([{ kind: 'stalled', summary: 's '.repeat(400) }])
  assert.ok(long.endsWith('…') && long.length <= 'Jarvis: Work has stalled: '.length + 300)
})

test('question and outcome text is cut to its limits', () => {
  const out = formatBatch([q({ question: 'w'.repeat(300).replace(/(.{9})/g, '$1 ') }), fin({ outcome: 'o '.repeat(300) }), { kind: 'away', summary: 's '.repeat(400) }])
  const lines = out.split('\n')
  assert.ok(lines[1].length < 200 + 120)
  assert.ok(lines[2].endsWith('…') && lines[2].length <= 'Done: alpha: '.length + 200)
  assert.ok(lines[3].endsWith('…') && lines[3].length <= 'While you were away: '.length + 300)
})

test('over 1900 characters keeps whole lines and points at the inbox', () => {
  const items = Array.from({ length: 30 }, (_, i) => fin({ project: `p${i}`, outcome: 'z '.repeat(150) }))
  const out = formatBatch(items)
  assert.ok(out.length <= 1900)
  const lines = out.split('\n')
  assert.match(lines[lines.length - 1], /^…and \d+ more in the Jarvis inbox\.$/)
  const shown = lines.length - 2
  assert.equal(lines[lines.length - 1], `…and ${30 - shown} more in the Jarvis inbox.`)
  assert.ok(lines.slice(1, -1).every((l) => l.startsWith('Done: p') && l.endsWith('…')))
  assert.equal(lines[0], 'Jarvis: 30 updates')
})

// ---- httpsTransport ----

type Call = { url: string; init: RequestInit }
function fakeFetch(respond: (c: Call) => Response | Promise<Response>): { fetcher: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetcher = (async (url: string, init: RequestInit) => { const c = { url, init }; calls.push(c); return respond(c) }) as unknown as typeof fetch
  return { fetcher, calls }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers })

test('whoAmI calls GET /users/@me with the bot header and no personal user agent', async () => {
  const { fetcher, calls } = fakeFetch(() => json({ username: 'JarvisBot' }))
  assert.deepEqual(await httpsTransport(() => TOKEN, fetcher).whoAmI(), { username: 'JarvisBot' })
  assert.equal(calls[0].url, 'https://discord.com/api/v10/users/@me')
  assert.equal(calls[0].init.method, 'GET')
  const h = calls[0].init.headers as Record<string, string>
  assert.equal(h.Authorization, `Bot ${TOKEN}`)
  assert.equal(h['User-Agent'], 'DiscordBot (jarvis, 1)')
})

test('openDm and send use the right paths and bodies, with mentions switched off', async () => {
  const { fetcher, calls } = fakeFetch((c) => (c.url.endsWith('/channels') ? json({ id: '222222222222222222' }) : json({ id: 'm1' })))
  const t = httpsTransport(() => TOKEN, fetcher)
  assert.equal(await t.openDm(USER), '222222222222222222')
  await t.send('222222222222222222', 'hello')
  assert.equal(calls[0].url, 'https://discord.com/api/v10/users/@me/channels')
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { recipient_id: USER })
  assert.equal(calls[1].url, 'https://discord.com/api/v10/channels/222222222222222222/messages')
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { content: 'hello', allowed_mentions: { parse: [] } })
  assert.equal((calls[1].init.headers as Record<string, string>)['Content-Type'], 'application/json')
})

test('status codes map to error codes, and no error shows the token, url or body', async () => {
  const cases: [number, string][] = [[401, 'token_refused'], [403, 'forbidden'], [404, 'http_error'], [500, 'http_error'], [502, 'http_error'], [429, 'rate_limited']]
  for (const [status, code] of cases) {
    const { fetcher } = fakeFetch(() => json({ message: `leaked ${TOKEN}`, retry_after: 2.5 }, status))
    const err = await httpsTransport(() => TOKEN, fetcher).whoAmI().then(() => null, (e: unknown) => e)
    assert.ok(err instanceof DiscordError, String(status))
    assert.equal(err.code, code)
    assert.equal(err.status, status)
    const shown = `${err.message} ${JSON.stringify(err)} ${err.stack ?? ''}`
    assert.ok(!shown.includes(TOKEN) && !shown.includes('discord.com') && !shown.includes('leaked'), String(status))
  }
})

test('429 takes the wait from the body, else from Retry-After', async () => {
  const body = fakeFetch(() => json({ retry_after: 1.5 }, 429, { 'retry-after': '9' }))
  const a = await httpsTransport(() => TOKEN, body.fetcher).send('1', 'x').catch((e: unknown) => e)
  assert.ok(a instanceof DiscordError)
  assert.equal(a.retryAfterMs, 1500)
  const header = fakeFetch(() => new Response('nope', { status: 429, headers: { 'retry-after': '7' } }))
  const b = await httpsTransport(() => TOKEN, header.fetcher).send('1', 'x').catch((e: unknown) => e)
  assert.ok(b instanceof DiscordError)
  assert.equal(b.retryAfterMs, 7000)
})

test('a rejected fetch is network, with the token out of the error', async () => {
  const fetcher = (async () => { throw new Error(`socket closed for ${TOKEN}`) }) as unknown as typeof fetch
  const err = await httpsTransport(() => TOKEN, fetcher).whoAmI().catch((e: unknown) => e)
  assert.ok(err instanceof DiscordError)
  assert.equal(err.code, 'network')
  assert.ok(!`${err.message} ${JSON.stringify(err)}`.includes(TOKEN))
})

test('a call that takes over 10 seconds is aborted as a timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fetcher = ((_url: string, init: RequestInit) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as unknown as typeof fetch
  const pending = httpsTransport(() => TOKEN, fetcher).whoAmI().catch((e: unknown) => e)
  t.mock.timers.tick(10_000)
  const err = await pending
  assert.ok(err instanceof DiscordError)
  assert.equal(err.code, 'timeout')
})

test('answers missing the fields are bad_response', async () => {
  const t1 = httpsTransport(() => TOKEN, fakeFetch(() => json({ nope: 1 })).fetcher)
  const t2 = httpsTransport(() => TOKEN, fakeFetch(() => new Response('<html>', { status: 200 })).fetcher)
  for (const call of [() => t1.whoAmI(), () => t1.openDm(USER), () => t2.whoAmI(), () => t2.send('1', 'x')]) {
    const err = await call().catch((e: unknown) => e)
    assert.ok(err instanceof DiscordError)
    assert.equal(err.code, 'bad_response')
  }
})

test('an unreadable saved token means token_unreadable and fetch is never called', async () => {
  const { fetcher, calls } = fakeFetch(() => json({}))
  const err = await httpsTransport(() => null, fetcher).whoAmI().catch((e: unknown) => e)
  assert.ok(err instanceof DiscordError)
  assert.equal(err.code, 'token_unreadable')
  assert.equal(calls.length, 0)
})

// ---- Notifier ----

function harness(over: { enabled?: boolean; token?: boolean; user?: string | null; transport?: Partial<Transport> | 'none' | 'throws'; batchMs?: number; minGapMs?: number } = {}) {
  let time = 1_000_000
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const state = { enabled: over.enabled ?? true, token: over.token ?? true, user: over.user === undefined ? USER : over.user }
  const sent: string[] = []
  const sentAt: number[] = []
  const stats: DiscordStatus[] = []
  const calls = { open: 0, send: 0, who: 0 }
  const behave = { sendFail: null as (() => unknown) | null, whoFail: null as (() => unknown) | null }
  const transport: Transport = {
    async whoAmI() { calls.who++; if (behave.whoFail) throw behave.whoFail(); return { username: 'JarvisBot' } },
    async openDm() { calls.open++; return '222222222222222222' },
    async send(_c, content) { calls.send++; if (behave.sendFail) throw behave.sendFail(); sent.push(content); sentAt.push(time) },
    ...(typeof over.transport === 'object' ? over.transport : {})
  }
  const n = new Notifier({
    transport: () => {
      if (over.transport === 'none') return null
      if (over.transport === 'throws') throw new Error(`transport blew up ${TOKEN}`)
      return transport
    },
    userId: () => state.user,
    enabled: () => state.enabled,
    hasToken: () => state.token,
    now: () => time,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: time + ms, fn }); return id },
    clearTimer: (id) => { timers.delete(id as number) },
    onStatus: (s) => stats.push(s),
    batchMs: over.batchMs,
    minGapMs: over.minGapMs
  })
  const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
  const advance = async (ms: number): Promise<void> => {
    const end = time + ms
    for (;;) {
      const next = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      timers.delete(next[0])
      time = Math.max(time, next[1].at)
      next[1].fn()
      await settle()
    }
    time = end
  }
  return { n, state, sent, sentAt, stats, calls, behave, timers, advance, settle, now: () => time }
}

const SEC = 1000
const MIN = 60 * SEC

test('a burst of five adds becomes one message after the batch wait', async () => {
  const h = harness()
  for (let i = 0; i < 5; i++) h.n.add(fin({ project: `p${i}` }))
  await h.advance(19 * SEC)
  assert.equal(h.sent.length, 0)
  await h.advance(1 * SEC)
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].startsWith('Jarvis: 5 updates'))
  assert.equal(h.calls.open, 1)
  assert.equal(h.n.status().state, 'ready')
  assert.equal(h.n.status().lastSent, h.now())
})

test('the next message waits for the minimum gap and keeps collecting meanwhile', async () => {
  const h = harness()
  h.n.add(fin({ project: 'one' }))
  await h.advance(20 * SEC)
  assert.equal(h.sent.length, 1)
  h.n.add(fin({ project: 'two' }))
  await h.advance(30 * SEC)
  h.n.add(fin({ project: 'three' }))
  await h.advance(29 * SEC)
  assert.equal(h.sent.length, 1)
  await h.advance(1 * SEC + 20 * SEC)
  assert.equal(h.sent.length, 2)
  assert.ok(h.sentAt[1] - h.sentAt[0] >= MIN)
  assert.ok(h.sent[1].includes('two') && h.sent[1].includes('three'))
  assert.equal(h.calls.open, 1)
})

test('the DM channel is looked up once per user', async () => {
  const h = harness({ minGapMs: 0, batchMs: 1 })
  h.n.add(fin())
  await h.advance(5)
  h.n.add(fin())
  await h.advance(5)
  assert.equal(h.sent.length, 2)
  assert.equal(h.calls.open, 1)
})

test('questions that can wait are dropped; now and soon are sent', async () => {
  const h = harness()
  h.n.add(q({ urgency: 'whenever' }))
  await h.advance(60 * SEC)
  assert.equal(h.sent.length, 0)
  h.n.add(q({ urgency: 'soon', id: 'i9' }))
  await h.advance(20 * SEC)
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].includes('[soon]') && h.sent[0].includes('i9'))
})

test('the gates: switched off, no token, no user drop items and report why', async () => {
  const off = harness({ enabled: false })
  off.n.add(fin())
  await off.advance(MIN)
  assert.equal(off.sent.length, 0)
  assert.deepEqual(off.n.status(), { state: 'off', reason: 'Discord is switched off.' })
  assert.equal((await off.n.check()).state, 'off')

  const noToken = harness({ token: false })
  noToken.n.add(fin())
  await noToken.advance(MIN)
  assert.equal(noToken.sent.length, 0)
  assert.deepEqual(noToken.n.status(), { state: 'no-token', reason: 'No bot token is set.' })
  assert.equal(noToken.calls.who, 0)

  const noUser = harness({ user: null })
  noUser.n.add(fin())
  await noUser.advance(MIN)
  assert.equal(noUser.sent.length, 0)
  assert.deepEqual(noUser.n.status(), { state: 'no-user', reason: 'No allowed user ID is set.' })
  assert.equal((await noUser.n.check()).state, 'no-user')
})

test('pending is capped at 50, dropping the oldest', async () => {
  const h = harness({ batchMs: 1, minGapMs: 0 })
  h.behave.sendFail = () => new DiscordError('network')
  for (let i = 0; i < 60; i++) h.n.add(fin({ project: `p${i}`, outcome: 'x' }))
  h.behave.sendFail = null
  await h.advance(5)
  assert.equal(h.sent.length, 1)
  assert.ok(!h.sent[0].includes('p9:'))
  assert.ok(h.sent[0].includes('Jarvis: 50 updates') || h.sent[0].includes('more in the Jarvis inbox'))
})

test('a refused token stops retries, keeps the items, and a good check lets them go', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('token_refused', 401)
  h.n.add(fin({ project: 'kept' }))
  await h.advance(20 * SEC)
  assert.equal(h.calls.send, 1)
  assert.equal(h.n.status().state, 'token-refused')
  assert.equal(h.n.status().reason, 'Discord refused the bot token. Paste a new one.')
  h.n.add(fin({ project: 'more' }))
  await h.advance(60 * MIN)
  assert.equal(h.calls.send, 1)
  assert.equal(h.timers.size, 0)
  h.behave.sendFail = null
  assert.equal((await h.n.check()).state, 'ready')
  await h.advance(30 * SEC)
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].includes('kept') && h.sent[0].includes('more'))
})

test('network failures retry quietly at 30 s, 2 min, 10 min, then every 10 min, keeping the batch', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('network')
  h.n.add(fin({ project: 'keep' }))
  await h.advance(20 * SEC)
  assert.equal(h.calls.send, 1)
  assert.deepEqual([h.n.status().state, h.n.status().reason], ['error', 'Could not reach Discord; will retry.'])
  await h.advance(29 * SEC)
  assert.equal(h.calls.send, 1)
  await h.advance(1 * SEC)
  assert.equal(h.calls.send, 2)
  await h.advance(2 * MIN - 1)
  assert.equal(h.calls.send, 2)
  await h.advance(1)
  assert.equal(h.calls.send, 3)
  await h.advance(10 * MIN)
  assert.equal(h.calls.send, 4)
  await h.advance(10 * MIN)
  assert.equal(h.calls.send, 5)
  h.behave.sendFail = null
  await h.advance(10 * MIN)
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].includes('keep'))
  assert.equal(h.n.status().state, 'ready')
  h.behave.sendFail = () => new DiscordError('timeout')
  h.n.add(fin())
  await h.advance(MIN + 20 * SEC)
  assert.equal(h.n.status().state, 'error')
})

test('forbidden drops the batch, does not retry, and says what to check', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('forbidden', 403)
  h.n.add(fin())
  await h.advance(20 * SEC)
  await h.advance(60 * MIN)
  assert.equal(h.calls.send, 1)
  assert.equal(h.n.status().state, 'error')
  assert.match(h.n.status().reason, /share the bot's server/)
  h.behave.sendFail = null
  h.n.add(fin({ project: 'fresh' }))
  await h.advance(30 * SEC)
  assert.equal(h.sent.length, 1)
  assert.ok(!h.sent[0].includes('Done: alpha: all done\n'))
})

test('rate limits retry after the wait, at least a second', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('rate_limited', 429, 5 * SEC)
  h.n.add(fin())
  await h.advance(20 * SEC)
  assert.equal(h.calls.send, 1)
  h.behave.sendFail = () => new DiscordError('rate_limited', 429, 10)
  await h.advance(5 * SEC)
  assert.equal(h.calls.send, 2)
  h.behave.sendFail = null
  await h.advance(999)
  assert.equal(h.calls.send, 2)
  await h.advance(1)
  assert.equal(h.calls.send, 3)
  assert.equal(h.sent.length, 1)
})

test('check reports the bot name, and maps failures to plain reasons', async () => {
  const h = harness()
  const ok = await h.n.check()
  assert.equal(ok.state, 'ready')
  assert.equal(ok.bot, 'JarvisBot')
  const cases: [DiscordError, DiscordStatus['state']][] = [
    [new DiscordError('token_refused', 401), 'token-refused'],
    [new DiscordError('forbidden', 403), 'error'],
    [new DiscordError('rate_limited', 429, 1000), 'error'],
    [new DiscordError('network'), 'error'],
    [new DiscordError('bad_response'), 'error']
  ]
  for (const [err, state] of cases) {
    h.behave.whoFail = () => err
    const s = await h.n.check()
    assert.equal(s.state, state, err.code)
  }
  assert.equal((await harness({ transport: 'none' }).n.check()).state, 'no-token')
})

test('onStatus fires on changes, not on repeats', async () => {
  const h = harness()
  await h.n.check()
  const after = h.stats.length
  await h.n.check()
  assert.ok(h.stats.some((s) => s.state === 'ready' && s.bot === 'JarvisBot'))
  assert.ok(h.stats.length - after <= 2)
})

test('test() sends at once, even when switched off, and needs a token and a user', async () => {
  const h = harness({ enabled: false })
  assert.equal(await h.n.test(), 'Sent. Check your Discord direct messages.')
  assert.deepEqual(h.sent, ['Jarvis: test message. If you can read this, Discord messages work.'])
  assert.equal(typeof h.n.status().lastSent, 'number')
  assert.equal(await harness({ token: false }).n.test(), 'No bot token is set.')
  assert.equal(await harness({ user: null }).n.test(), 'No allowed user ID is set.')
})

test('test() does not use up the gap between batches', async () => {
  const h = harness()
  await h.n.test()
  h.n.add(fin())
  await h.advance(20 * SEC)
  assert.equal(h.sent.length, 2)
})

test('test() returns the reason when it fails, and a good test clears a refused token', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('token_refused', 401)
  assert.equal(await h.n.test(), 'Discord refused the bot token. Paste a new one.')
  assert.equal(h.n.status().state, 'token-refused')
  h.behave.sendFail = () => new DiscordError('network')
  assert.equal(await h.n.test(), 'Could not reach Discord.')
  h.behave.sendFail = () => new DiscordError('forbidden', 403)
  assert.match(await h.n.test(), /share the bot's server/)
  h.behave.sendFail = null
  assert.equal(await h.n.test(), 'Sent. Check your Discord direct messages.')
  assert.equal(h.n.status().state, 'ready')
})

test('sendNow: switched off returns the off reason and sends nothing', async () => {
  const h = harness({ enabled: false })
  assert.deepEqual(await h.n.sendNow('Alert: hi'), { ok: false, reason: 'Discord is switched off.' })
  assert.equal(h.calls.send, 0)
})

test('sendNow: success sends to the DM at once, cleaned, without using up the gap', async () => {
  const h = harness()
  assert.deepEqual(await h.n.sendNow(`Alert: pay it, token: hunter2 \`rm -rf x\``), { ok: true })
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].startsWith('Alert: pay it'))
  assert.ok(!h.sent[0].includes('hunter2') && !h.sent[0].includes('rm -rf'))
  assert.equal(typeof h.n.status().lastSent, 'number')
  h.n.add(fin())
  await h.advance(20 * SEC)
  assert.equal(h.sent.length, 2)
  assert.deepEqual(await h.n.sendNow('  '), { ok: false, reason: 'Nothing to send.' })
})

test('sendNow: forbidden returns the forbidden reason and sets the status', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('forbidden', 403)
  const r = await h.n.sendNow('Alert: hi')
  assert.equal(r.ok, false)
  assert.match(r.ok ? '' : r.reason, /share the bot's server/)
  assert.equal(h.n.status().state, 'error')
  h.behave.sendFail = () => new DiscordError('network')
  assert.deepEqual(await h.n.sendNow('Alert: hi'), { ok: false, reason: 'Could not reach Discord.' })
  h.n.stop()
  assert.deepEqual(await h.n.sendNow('Alert: hi'), { ok: false, reason: 'Jarvis is shutting down.' })
})

test('a throwing transport never escapes add, check, test or the timer', async () => {
  for (const mode of ['throws', { send: async () => { throw new Error(`boom ${TOKEN}`) } }, { openDm: async () => { throw 'string thrown' } }] as const) {
    const h = harness({ transport: mode })
    assert.doesNotThrow(() => h.n.add(fin()))
    await h.advance(20 * SEC)
    assert.ok(typeof (await h.n.check()).state === 'string')
    assert.ok(typeof (await h.n.test()) === 'string')
    assert.equal(h.sent.length, 0)
  }
  const bad = harness()
  assert.doesNotThrow(() => bad.n.add(null as unknown as DiscordItem))
  const loud = new Notifier({ transport: () => null, userId: () => { throw new Error('x') }, enabled: () => true, hasToken: () => true })
  assert.doesNotThrow(() => loud.add(fin()))
  loud.stop()
})

test('plain hides colon-form secrets and leaves inline code out', () => {
  for (const c of ['password: hunter2', 'token: abc123', 'secret: shh', 'API key: xyz789', 'api_key: xyz789']) {
    const out = plain(`please use ${c} for it`, 200)
    assert.ok(out.includes('[hidden]'), c)
    assert.ok(!out.includes(c.split(': ').pop() as string), c)
  }
  assert.equal(plain('set `API_KEY` and `rm -rf x` first', 100), 'set (code left out) and (code left out) first')
})

test('isApprovalQuestion: an approval key, several keys or a grant; nothing else', () => {
  assert.equal(isApprovalQuestion({ approvalKey: 'k' }), true)
  assert.equal(isApprovalQuestion({ approvalKeys: ['a', 'b'] }), true)
  assert.equal(isApprovalQuestion({ grant: { lead: 'x' } }), true)
  assert.equal(isApprovalQuestion({ push: { project: 'p', branch: 'main' } }), true)
  assert.equal(discordDecisionAllowed({ push: { project: 'p' } }, 'approve', false), false)
  assert.equal(discordDecisionAllowed({ push: { project: 'p' } }, 'answer', true), false)
  assert.equal(discordDecisionAllowed({ push: { project: 'p' } }, 'approve', true), true)
  assert.equal(isApprovalQuestion({}), false)
  assert.equal(isApprovalQuestion({ approvalKey: '', approvalKeys: [], grant: undefined }), false)
  assert.equal(isApprovalQuestion({ approvalKey: null, approvalKeys: null }), false)
})

test('check forgets the cached DM channel, so a changed user ID is opened afresh', async () => {
  const h = harness({ batchMs: 1, minGapMs: 0 })
  h.n.add(fin())
  await h.advance(5)
  h.n.add(fin())
  await h.advance(5)
  assert.equal(h.calls.open, 1)
  assert.equal(h.calls.send, 2)
  await h.n.check()
  h.n.add(fin())
  await h.advance(5)
  assert.equal(h.calls.open, 2)
})

test('a check that fails for a passing reason looks again quietly, with the normal backoff', async () => {
  const h = harness()
  h.behave.whoFail = () => new DiscordError('network')
  assert.equal((await h.n.check()).state, 'error')
  assert.equal(h.timers.size, 1)
  await h.advance(30 * SEC - 1)
  assert.equal(h.calls.who, 1)
  await h.advance(1)
  assert.equal(h.calls.who, 2)
  assert.equal(h.timers.size, 1)
  await h.advance(2 * MIN - 1)
  assert.equal(h.calls.who, 2)
  await h.advance(1)
  assert.equal(h.calls.who, 3)
  h.behave.whoFail = null
  await h.advance(10 * MIN)
  assert.equal(h.calls.who, 4)
  assert.equal(h.n.status().state, 'ready')
  assert.equal(h.timers.size, 0)
  // Each passing failure kind schedules one, a rate limit after its own wait.
  for (const err of [new DiscordError('timeout'), new DiscordError('http_error', 500), new DiscordError('bad_response')]) {
    const k = harness()
    k.behave.whoFail = () => err
    await k.n.check()
    assert.equal(k.timers.size, 1, err.code)
  }
  const rl = harness()
  rl.behave.whoFail = () => new DiscordError('rate_limited', 429, 5 * SEC)
  await rl.n.check()
  await rl.advance(5 * SEC)
  assert.equal(rl.calls.who, 2)
  // A refused token is not retried by a check.
  const refused = harness()
  refused.behave.whoFail = () => new DiscordError('token_refused', 401)
  await refused.n.check()
  assert.equal(refused.timers.size, 0)
})

test('a check that releases held items after a failed one sends them once Discord answers', async () => {
  const h = harness()
  h.behave.whoFail = () => new DiscordError('network')
  h.n.add(fin({ project: 'held' }))
  await h.n.check()
  h.behave.whoFail = null
  await h.advance(31 * SEC)
  assert.equal(h.n.status().state, 'ready')
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].includes('held'))
})

test('any other 4xx (a wrong user ID) drops the batch, says so, and does not retry', async () => {
  for (const status of [400, 404]) {
    const h = harness()
    h.behave.sendFail = () => new DiscordError('http_error', status)
    h.n.add(fin())
    await h.advance(20 * SEC)
    await h.advance(60 * MIN)
    assert.equal(h.calls.send, 1, String(status))
    assert.deepEqual([h.n.status().state, h.n.status().reason], ['error', 'Discord did not accept that user ID. Check it in Settings.'])
    assert.equal(await h.n.test(), 'Discord did not accept that user ID. Check it in Settings.')
  }
  const open = harness({ transport: { openDm: async () => { throw new DiscordError('http_error', 400) } } })
  open.n.add(fin())
  await open.advance(20 * SEC)
  await open.advance(60 * MIN)
  assert.equal(open.calls.send, 0)
  assert.equal(open.n.status().state, 'error')
  assert.match(open.n.status().reason, /user ID/)
  // A server error still retries.
  const five = harness()
  five.behave.sendFail = () => new DiscordError('http_error', 500)
  five.n.add(fin())
  await five.advance(20 * SEC)
  await five.advance(30 * SEC)
  assert.equal(five.calls.send, 2)
})

test('a rate limit with no usable wait uses the normal backoff and counts as a failure', async () => {
  const h = harness()
  h.behave.sendFail = () => new DiscordError('rate_limited', 429)
  h.n.add(fin())
  await h.advance(20 * SEC)
  assert.equal(h.calls.send, 1)
  await h.advance(29 * SEC)
  assert.equal(h.calls.send, 1)
  await h.advance(1 * SEC)
  assert.equal(h.calls.send, 2)
  await h.advance(2 * MIN - 1)
  assert.equal(h.calls.send, 2)
  await h.advance(1)
  assert.equal(h.calls.send, 3)
  h.behave.sendFail = null
  await h.advance(10 * MIN)
  assert.equal(h.sent.length, 1)
})

test('a saved token that cannot be read has its own reason, keeps the items, and does not retry', async () => {
  const reason = "The saved token can't be read. Paste it again."
  const h = harness()
  h.behave.sendFail = () => new DiscordError('token_unreadable')
  h.n.add(fin({ project: 'kept' }))
  await h.advance(20 * SEC)
  await h.advance(60 * MIN)
  assert.equal(h.calls.send, 1)
  assert.deepEqual([h.n.status().state, h.n.status().reason], ['token-refused', reason])
  assert.equal(await h.n.test(), reason)
  h.behave.whoFail = () => new DiscordError('token_unreadable')
  const c = await h.n.check()
  assert.deepEqual([c.state, c.reason], ['token-refused', reason])
  assert.equal(h.timers.size, 0)
  h.behave.sendFail = null
  h.behave.whoFail = null
  assert.equal((await h.n.check()).state, 'ready')
  await h.advance(30 * SEC)
  assert.ok(h.sent[0].includes('kept'))
})

test('a check that finds a gate failing clears the held items', async () => {
  const h = harness()
  h.n.add(fin({ project: 'stale' }))
  h.state.enabled = false
  assert.equal((await h.n.check()).state, 'off')
  h.state.enabled = true
  await h.advance(5 * MIN)
  assert.equal(h.sent.length, 0)
  for (const [key, value] of [['token', false], ['user', null]] as const) {
    const g = harness()
    g.n.add(fin())
    ;(g.state as Record<string, unknown>)[key] = value
    await g.n.check()
    ;(g.state as Record<string, unknown>)[key] = key === 'token' ? true : USER
    await g.advance(5 * MIN)
    assert.equal(g.sent.length, 0, key)
  }
})

test('stop clears the timer, and nothing is sent afterwards', async () => {
  const h = harness()
  h.n.add(fin())
  assert.equal(h.timers.size, 1)
  h.n.stop()
  assert.equal(h.timers.size, 0)
  await h.advance(MIN)
  assert.equal(h.sent.length, 0)
})

test('the token never shows in any status, reason or return value on any failure path', async () => {
  const seen: string[] = []
  const errors: (() => unknown)[] = [
    () => new Error(`plain failure ${TOKEN}`),
    () => `thrown string ${TOKEN}`,
    () => Object.assign(new DiscordError('network'), { message: `Bot ${TOKEN}` }),
    () => new DiscordError('token_refused', 401),
    () => new DiscordError('forbidden', 403),
    () => new DiscordError('rate_limited', 429, 1000),
    () => new DiscordError('http_error', 500),
    () => new DiscordError('timeout'),
    () => new DiscordError('bad_response')
  ]
  for (const make of errors) {
    const h = harness()
    h.behave.sendFail = make
    h.behave.whoFail = make
    h.n.add(fin({ outcome: `done with ${TOKEN}` }))
    await h.advance(20 * SEC)
    await h.advance(3 * MIN)
    seen.push(JSON.stringify(await h.n.check()), await h.n.test(), JSON.stringify(h.n.status()), JSON.stringify(h.stats))
  }
  const ok = harness()
  ok.n.add(fin({ outcome: `done with ${TOKEN}` }))
  await ok.advance(20 * SEC)
  seen.push(JSON.stringify(ok.n.status()), ...ok.sent)
  assert.ok(seen.length > 0)
  for (const s of seen) assert.ok(!s.includes(TOKEN) && !s.includes('CCCCCCCCCCCC'), s)
})

// ---- reply and report ----

test('a report line names the project and item and carries no report content', () => {
  const out = formatBatch([{ kind: 'report', id: 'q12', project: 'Alpha', urgency: 'soon' }])
  assert.equal(out, 'Jarvis: [soon] Alpha: a report is waiting for your sign-off (inbox id q12).')
})

test('a report that can wait is dropped; a soon one is sent', async () => {
  const h = harness()
  h.n.add({ kind: 'report', id: 'q1', project: 'alpha', urgency: 'whenever' })
  await h.advance(60 * SEC)
  assert.equal(h.sent.length, 0)
  h.n.add({ kind: 'report', id: 'q2', project: 'alpha', urgency: 'soon' })
  await h.advance(20 * SEC)
  assert.equal(h.sent.length, 1)
})

test('reply goes out at once, ignoring the batch wait and the gap, and is cleaned', async () => {
  const h = harness()
  h.n.add(fin())
  await h.advance(20 * SEC)
  assert.equal(h.sent.length, 1)
  h.n.reply(`Done.

See \`npm test\` and ${FAKE_KEY} @everyone`)
  await h.settle()
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1], 'Done.\nSee (code left out) and [hidden]')
  assert.equal(h.sentAt[1], h.sentAt[0])
})

test('reply sends nothing when empty after cleaning, switched off, without token or user, blocked or stopped', async () => {
  const h = harness()
  h.n.reply('   ')
  h.n.reply('@everyone')
  await h.settle()
  assert.equal(h.sent.length, 0)
  for (const over of [{ enabled: false }, { token: false }, { user: null }]) {
    const g = harness(over)
    g.n.reply('hello')
    await g.settle()
    assert.equal(g.sent.length, 0)
  }
  const b = harness()
  b.behave.sendFail = () => new DiscordError('token_refused', 401)
  b.n.reply('first')
  await b.settle()
  assert.equal(b.n.status().state, 'token-refused')
  b.behave.sendFail = null
  b.n.reply('second')
  await b.settle()
  assert.equal(b.sent.length, 0)
  const s = harness()
  s.n.stop()
  s.n.reply('hello')
  await s.settle()
  assert.equal(s.sent.length, 0)
})

test('reply never throws, and a failure only sets status', async () => {
  const t = harness({ transport: 'throws' })
  assert.doesNotThrow(() => t.n.reply('hello'))
  await t.settle()
  const h = harness()
  h.behave.sendFail = () => new DiscordError('network')
  h.n.reply('hello')
  await h.settle()
  assert.equal(h.n.status().state, 'error')
})

test('at most ten replies in a rolling minute; the rest are dropped, and room returns later', async () => {
  const h = harness()
  for (let i = 0; i < 12; i++) h.n.reply(`r${i}`)
  await h.settle()
  assert.equal(h.sent.length, 10)
  assert.ok(!h.sent.includes('r10'))
  await h.advance(61 * SEC)
  h.n.reply('later')
  await h.settle()
  assert.equal(h.sent.length, 11)
})

test('reply keeps its line breaks, cleans each line, drops empty lines and caps the whole', async () => {
  const h = harness()
  h.n.reply('one  \n\n  two @everyone\n   \nthree')
  await h.settle()
  assert.equal(h.sent[0], 'one\ntwo\nthree')
  const h2 = harness()
  h2.n.reply(Array.from({ length: 400 }, (_, i) => `line ${i} xxxxxxxx`).join('\n'))
  await h2.settle()
  assert.ok(h2.sent[0].length <= 1900 && h2.sent[0].includes('\n'))
})

test('reply leaves out the inside of a fenced block over several lines, closed or not', async () => {
  const h = harness()
  h.n.reply('Before\n```js\nconst hidden = 1\nmore hidden\n```\nAfter')
  h.n.reply('Start\n```\nhidden one\nhidden two')
  await h.settle()
  assert.deepEqual(h.sent, ['Before\n(code left out)\nAfter', 'Start\n(code left out)'])
})

test('reply hides a value on the line after its label, and a code span across lines', async () => {
  const h = harness()
  h.n.reply('The password:\nhunter2\nand token =\nabc123')
  h.n.reply('Run `one\ntwo` now')
  await h.settle()
  assert.deepEqual(h.sent, ['The password: [hidden]\nand token=[hidden]', 'Run (code left out) now'])
})

test('a merge item is an approval and Discord never decides it, even with a PIN', () => {
  const m = { merge: { lead: 'x' } }
  assert.equal(isApprovalQuestion(m), true)
  for (const d of ['approve', 'reject', 'answer', 'ok'] as const) for (const pin of [true, false]) assert.equal(discordDecisionAllowed(m, d, pin), false, `${d} ${pin}`)
  assert.match(MERGE_DISCORD_REPLY, /Jarvis inbox/)
})

test('a held item with keys, and a batch with a download offer, take no yes from Discord, PIN or not; a refusal still goes', () => {
  const held = { held: 'refusal', approvalKeys: ['a'] }
  const offer = { approvalKeys: ['a', 'b'], downloadOffer: { prefix: ['x'], urls: ['u'] } }
  for (const s of [held, offer]) {
    assert.equal(inboxOnlyYes(s), true)
    for (const d of ['approve', 'ok', 'answer'] as const) for (const pin of [true, false]) assert.equal(discordDecisionAllowed(s, d, pin), false, `${d} ${pin}`)
    assert.equal(discordDecisionAllowed(s, 'reject', false), true)
  }
  assert.match(INBOX_YES_DISCORD_REPLY, /Jarvis inbox/)
  assert.equal(inboxOnlyYes({ approvalKeys: ['a'] }), false)
  assert.equal(inboxOnlyYes({ held: 'question' }), false)
})

test('discordDecisionAllowed: approval items need the PIN for anything but reject, and take no free answer', () => {
  const shapes = [{ approvalKey: 'k' }, { approvalKeys: ['a', 'b'] }, { grant: { x: 1 } }]
  for (const s of shapes) {
    for (const d of ['approve', 'ok', 'answer'] as const) assert.equal(discordDecisionAllowed(s, d, false), false, `${JSON.stringify(s)} ${d}`)
    assert.equal(discordDecisionAllowed(s, 'reject', false), true)
    assert.equal(discordDecisionAllowed(s, 'approve', true), true)
    assert.equal(discordDecisionAllowed(s, 'ok', true), true)
    assert.equal(discordDecisionAllowed(s, 'answer', true), false)
  }
  for (const s of [{}, { approvalKey: null, approvalKeys: [] }]) {
    for (const d of ['approve', 'reject', 'answer', 'ok'] as const) assert.equal(discordDecisionAllowed(s, d, false), true)
  }
})
