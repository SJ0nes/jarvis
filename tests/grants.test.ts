import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verify, createPublicKey } from 'node:crypto'
import { normaliseHost, normaliseSites, describeGrant, createGrantStore, newGrantKeys, GRANT_TTL_MS } from '../src/main/grants.ts'

test('normaliseHost: lower-cases, keeps port, strips scheme and path', () => {
  assert.equal(normaliseHost('WWW.Example.com'), 'www.example.com')
  assert.equal(normaliseHost('localhost:5173'), 'localhost:5173')
  assert.equal(normaliseHost('https://www.x.com/a?b=1#c'), 'www.x.com')
  assert.equal(normaliseHost('http://localhost:3000/app'), 'localhost:3000')
  assert.equal(normaliseHost('  example.com  '), 'example.com')
})

test('normaliseHost: rejects wildcards, empty, spaces, user@, bad ports', () => {
  for (const bad of ['', '   ', '*.example.com', '*', 'a b.com', 'https://u@example.com', 'u:p@example.com', 'x.com:99999', 'x.com:', '.x.com', 'x..com', 'x.com.', '[::1]', 'exa$mple.com', 'https://', 'https://x.com/a b']) {
    assert.equal(normaliseHost(bad), null, bad)
  }
})

test('normaliseSites: merges duplicates, dedupes kinds, caps at 5, rejects bad input', () => {
  const ok = normaliseSites([{ host: 'https://A.com/x', kinds: ['drag', 'drag'] }, { host: 'a.com', kinds: ['type'] }])
  assert.deepEqual(ok, { sites: [{ host: 'a.com', kinds: ['drag', 'type'] }] })
  assert.ok('error' in normaliseSites([]))
  assert.ok('error' in normaliseSites([{ host: '*.a.com', kinds: ['drag'] }]))
  assert.ok('error' in normaliseSites([{ host: 'a.com', kinds: [] }]))
  assert.ok('error' in normaliseSites([{ host: 'a.com', kinds: ['rm'] }]))
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((h) => ({ host: `${h}.com`, kinds: ['drag'] }))
  assert.ok('error' in normaliseSites(six))
  assert.ok('error' in normaliseSites([{ host: 'a.com', kinds: ['click'] }]))
})

test('describeGrant: plain words built from the payload', () => {
  const t = describeGrant('lead-foo', [{ host: 'www.example.com', kinds: ['type', 'drag', 'key'] }, { host: 'localhost:5173', kinds: ['network', 'drag'] }])
  assert.equal(
    t,
    'Let lead-foo, for its current task only, on www.example.com: drag, type, press keys; on localhost:5173: drag, read network requests. The guard refuses typing it can tell is a password, card number or login, and account, settings and payment pages; other sites and anything on the always-ask list still ask. Ends when the task ends or you withdraw it.'
  )
  assert.match(describeGrant('lead-foo', [{ host: 'a.com', kinds: ['drag'] }], 'Shop'), /^Let lead-foo \(Shop\), for its current task only, on a\.com: drag./)
})

test('store: add, list live only, withdraw, clear lead', () => {
  let now = 1_000_000
  const s = createGrantStore(() => now)
  const g = s.add({ lead: 'lead-a', taskId: 't1', sites: [{ host: 'a.com', kinds: ['drag'] }], reason: 'r' })
  assert.equal(g.expiresAt - g.createdAt, GRANT_TTL_MS)
  s.add({ lead: 'lead-b', taskId: 't2', sites: [{ host: 'b.com', kinds: ['type'] }], reason: 'r' })
  assert.equal(s.list().length, 2)
  assert.equal(s.withdraw(g.id), true)
  assert.equal(s.withdraw(g.id), false)
  assert.equal(s.clearLead('lead-b'), 1)
  assert.equal(s.list().length, 0)
  s.add({ lead: 'lead-a', taskId: 't1', sites: [{ host: 'a.com', kinds: ['drag'] }], reason: 'r' })
  now += GRANT_TTL_MS + 1
  assert.equal(s.list().length, 0)
})

test('serialise: signed body the guard can verify; expired grants left out', () => {
  let now = 5_000
  const s = createGrantStore(() => now)
  const { privateKey, publicKeyB64 } = newGrantKeys()
  s.add({ lead: 'lead-a', taskId: 't1', sites: [{ host: 'a.com', kinds: ['drag'] }], reason: 'r' })
  const file = JSON.parse(s.serialise(privateKey)) as { body: string; sig: string }
  const pub = createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' })
  assert.equal(verify(null, Buffer.from(file.body), pub, Buffer.from(file.sig, 'base64')), true)
  assert.equal(verify(null, Buffer.from(file.body + ' '), pub, Buffer.from(file.sig, 'base64')), false)
  assert.equal((JSON.parse(file.body) as { grants: unknown[] }).grants.length, 1)
  now += GRANT_TTL_MS + 1
  const empty = JSON.parse(s.serialise(privateKey)) as { body: string }
  assert.equal(empty.body, JSON.stringify({ grants: [], downloads: [] }))
})

const dl = { taskId: 't1', prefix: ['python', '-I', 'tools/watch.py'], urls: ['https://media.example/v/1', 'https://media.example/v/2'], reason: 'r' }

test('serialise: the signed body holds browser and download grants in their own arrays', () => {
  let now = 5_000
  const s = createGrantStore(() => now)
  const { privateKey, publicKeyB64 } = newGrantKeys()
  s.add({ lead: 'lead-a', taskId: 't1', sites: [{ host: 'a.com', kinds: ['drag'] }], reason: 'r' })
  const d = s.addDownload({ lead: 'lead-a', ...dl })
  assert.equal(d.expiresAt - d.createdAt, GRANT_TTL_MS)
  const file = JSON.parse(s.serialise(privateKey)) as { body: string; sig: string }
  const pub = createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' })
  assert.equal(verify(null, Buffer.from(file.body), pub, Buffer.from(file.sig, 'base64')), true)
  const body = JSON.parse(file.body) as { grants: { sites: unknown[] }[]; downloads: { id: string; prefix: string[]; urls: string[] }[] }
  assert.equal(body.grants.length, 1)
  assert.ok(body.grants.every((g) => Array.isArray(g.sites)))
  assert.deepEqual(body.downloads.map((x) => x.id), [d.id])
  assert.deepEqual(body.downloads[0]?.prefix, dl.prefix)
  assert.deepEqual(body.downloads[0]?.urls, dl.urls)
  now += GRANT_TTL_MS + 1
  assert.equal((JSON.parse(s.serialise(privateKey)) as { body: string }).body, JSON.stringify({ grants: [], downloads: [] }))
})

test('store: download grants list live only; withdraw and clearLead cover them', () => {
  let now = 1_000_000
  const s = createGrantStore(() => now)
  const a = s.addDownload({ lead: 'lead-a', ...dl })
  s.addDownload({ lead: 'lead-b', ...dl })
  s.add({ lead: 'lead-b', taskId: 't2', sites: [{ host: 'b.com', kinds: ['type'] }], reason: 'r' })
  assert.equal(s.downloads().length, 2)
  assert.equal(s.list().length, 1)
  assert.equal(s.withdraw(a.id), true)
  assert.equal(s.withdraw(a.id), false)
  assert.equal(s.clearLead('lead-b'), 2)
  assert.equal(s.downloads().length, 0)
  assert.equal(s.list().length, 0)
  s.addDownload({ lead: 'lead-a', ...dl })
  now += GRANT_TTL_MS + 1
  assert.equal(s.downloads().length, 0)
})
