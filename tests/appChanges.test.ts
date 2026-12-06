// Spoken changes to a local app, sent to its change route. Everything here is made up: the app, firms, contacts and
// data file (in a temp folder) and a stand-in server on the loopback address that checks what it is sent.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeCommands, postChange, readChanges, type ChangeDeps, type ChangesConfig } from '../src/main/appChanges.ts'
import type { AppEntry } from '../src/main/appControl.ts'
import { bare, normalise, type VoiceCommand } from '../src/main/voiceCommands.ts'
import type { Change, Done, Prepared } from '../src/main/voiceConfirm.ts'

const DIR = mkdtempSync(join(tmpdir(), 'jarvis-changes-'))
const FILE = join(DIR, 'data.json')
const NOW = new Date('2026-11-27T12:00:00Z') // a Friday
const HEADER = 'x-test-change'
const STAGES = { saved: 'saved', applied: 'applied', online_test: 'online test', interview: 'interview', assessment_centre: 'assessment centre', offer: 'offer', rejected: 'rejected', withdrawn: 'withdrawn' }

type Json = Record<string, any>
type Reply = { status: number; json?: unknown } | 'hang' | 'reset'
interface Stub {
  url: string
  seen: { headers: Json; rawHeaders: string[]; body: Json }[]
  reply: (body: Json, n: number) => Reply
  close: () => Promise<void>
}

const stubs: Stub[] = []
after(async () => {
  for (const s of stubs) await s.close()
  rmSync(DIR, { recursive: true, force: true })
})

async function startStub(reply: Stub['reply']): Promise<Stub> {
  const seen: Stub['seen'] = []
  let port = 0
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      let body: Json = {}
      try {
        body = JSON.parse(raw)
      } catch {
        // left empty
      }
      seen.push({ headers: req.headers, rawHeaders: req.rawHeaders, body })
      const h = req.headers
      const send = (status: number, json: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(json))
      }
      if (h.host !== `127.0.0.1:${port}` || h[HEADER] !== '1' || 'origin' in h || Object.keys(h).some((k) => k.startsWith('sec-fetch'))) return send(403, { ok: false, error: 'Forbidden.' })
      if (!String(h['content-type']).startsWith('application/json')) return send(415, { ok: false })
      const r = stub.reply(body, seen.length)
      if (r === 'hang') return
      if (r === 'reset') return void req.socket.destroy()
      send(r.status, r.json)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  const stub: Stub = {
    url: `http://127.0.0.1:${port}/api/local/change`,
    seen,
    reply,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())))
  }
  stubs.push(stub)
  return stub
}

// The made-up data. a2 and a3 are one firm's two roles; Dana is two contacts; Eli has no follow-up.
const BASE = {
  version: 4,
  store: {
    firms: [{ id: 'f1', name: 'Acme Bank' }, { id: 'f2', name: 'Birch Partners' }, { id: 'f3', name: 'Cedar Capital' }, { id: 'f4', name: 'Gamma' }, { id: 'f5', name: 'Gamma To Review' }],
    applications: [
      { id: 'a1', firmId: 'f1', role: 'Analyst', stage: 'saved', interviewRound: null, appliedOn: null, nextEvent: 'applications close', nextEventOn: '2026-12-04' },
      { id: 'a2', firmId: 'f2', role: 'Analyst', stage: 'applied', interviewRound: null, appliedOn: '2026-11-01', nextEvent: null, nextEventOn: null },
      { id: 'a3', firmId: 'f2', role: 'Engineer', stage: 'interview', interviewRound: 1, appliedOn: '2026-11-01', nextEvent: 'final round', nextEventOn: '2026-12-10' },
      { id: 'a4', firmId: 'f3', role: 'Associate', stage: 'offer', interviewRound: null, appliedOn: '2026-10-01', nextEvent: null, nextEventOn: null },
      { id: 'a5', firmId: 'f4', role: 'Clerk', stage: 'saved', interviewRound: null, appliedOn: null, nextEvent: null, nextEventOn: null },
      { id: 'a6', firmId: 'f5', role: 'Clerk', stage: 'saved', interviewRound: null, appliedOn: null, nextEvent: null, nextEventOn: null }
    ],
    contacts: [
      { id: 'c1', name: 'Dana Reed', firmId: 'f1', followUpOn: '2026-12-01' },
      { id: 'c2', name: 'Eli Moss', firmId: 'f2', followUpOn: null },
      { id: 'c3', name: 'Dana Park', firmId: 'f2', followUpOn: '2026-12-02' },
      { id: 'c4', name: 'Fay Stone', firmId: null, followUpOn: '2026-12-03' }
    ]
  }
}

const fresh = (): Json => structuredClone(BASE)
const put = (change?: (d: Json) => void): Json => {
  const d = fresh()
  change?.(d)
  writeFileSync(FILE, JSON.stringify(d))
  return d
}
const row = (d: Json, id: string): Json => [...d.store.applications, ...d.store.contacts].find((r: Json) => r.id === id)
const view = (id: string, over: Json = {}): Json => ({ ...pick(row(fresh(), id)), ...over })
const pick = ({ id, stage, interviewRound, appliedOn, nextEvent, nextEventOn, followUpOn }: Json): Json => (followUpOn !== undefined ? { id, followUpOn } : { id, stage, interviewRound, appliedOn, nextEvent, nextEventOn })

const ok = (before: Json, now: Json): Reply => ({ status: 200, json: { ok: true, before, after: now } })
const config = (url: string, over: Json = {}): Json => ({ url, header: HEADER, file: FILE, version: { field: 'version', is: 4 }, stages: STAGES, ...over })
const desk = (changes: unknown): AppEntry & { changes?: unknown } => ({ name: 'Desk', open: 'http://localhost:3170', changes })

interface Rig {
  stub: Stub
  commands: VoiceCommand[]
  /** What the sentence is prepared as; exactly one command must hear it. */
  prepare: (text: string) => Promise<Prepared>
  asked: (text: string) => Promise<Change>
  refused: (text: string) => Promise<Extract<Prepared, { kind: 'refuse' }>>
}

async function rig(reply: Stub['reply'] = () => ({ status: 500 }), o: { deps?: Partial<ChangeDeps>; down?: boolean; changes?: Json } = {}): Promise<Rig> {
  const stub = await startStub(reply)
  if (o.down) await stub.close()
  put()
  const commands = changeCommands([desk(config(stub.url, o.changes))], { now: () => NOW, timeoutMs: 400, ...o.deps }, (why) => assert.fail(why))
  const prepare = async (text: string): Promise<Prepared> => {
    const hit = commands.filter((c) => c.hears!(bare(text)))
    assert.equal(hit.length, 1, `exactly one command hears: ${text}`)
    return hit[0].confirm!(text)
  }
  return {
    stub,
    commands,
    prepare,
    async asked(text) {
      const p = await prepare(text)
      assert.equal(p.kind, 'confirm', `${text} -> ${p.kind === 'refuse' ? p.say : ''}`)
      return (p as Extract<Prepared, { kind: 'confirm' }>).change
    },
    async refused(text) {
      const p = await prepare(text)
      assert.equal(p.kind, 'refuse', text)
      return p as Extract<Prepared, { kind: 'refuse' }>
    }
  }
}

const GOOD_STAGE = (id = 'a1'): Stub['reply'] => (b) => ok(view(id), view(id, { stage: b.stage, appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null }))

test('commands exist only for an app with a valid changes block, three each, none run without a yes', async () => {
  const warned: string[] = []
  const t = await rig()
  assert.deepEqual(t.commands.map((c) => [c.id, c.effect, c.app, c.phrases]), [
    ['app-change-stage', 'change', 'Desk', []],
    ['app-change-next', 'change', 'Desk', []],
    ['app-change-follow-up', 'change', 'Desk', []]
  ])
  assert.ok(t.commands.every((c) => typeof c.hears === 'function' && typeof c.confirm === 'function'))
  const none = changeCommands([{ name: 'Plain', open: 'https://example.com/' }, desk(config('https://127.0.0.1:1/x'))], { now: () => NOW }, (w) => warned.push(w))
  assert.deepEqual(none, [])
  assert.equal(warned.length, 1)
  assert.match(warned[0], /^Desk: /)
})

test('config: only a loopback address, a plain header, a local json file, a version and the eight stages are accepted', () => {
  const good = config('http://127.0.0.1:3170/api/local/change')
  const warned: string[] = []
  const read = (raw: unknown): ChangesConfig | null => readChanges(raw, (w) => warned.push(w))
  assert.deepEqual(read(good), good)
  assert.deepEqual(warned, [])
  const bad: [string, unknown][] = [
    ['localhost', config('http://localhost:3170/api/local/change')],
    ['127.0.0.2', config('http://127.0.0.2:3170/api/local/change')],
    ['https', config('https://127.0.0.1:3170/api/local/change')],
    ['port 0', config('http://127.0.0.1:0/x')],
    ['port too big', config('http://127.0.0.1:65536/x')],
    ['no port', config('http://127.0.0.1/x')],
    ['no path', config('http://127.0.0.1:3170')],
    ['query', config('http://127.0.0.1:3170/x?a=1')],
    ['userinfo', config('http://a@127.0.0.1:3170/x')],
    ['trailing text', config('http://127.0.0.1:3170/x y')],
    ['header without x-', config('http://127.0.0.1:3170/x', { header: 'content-type' })],
    ['header capitals', config('http://127.0.0.1:3170/x', { header: 'X-Test-Change' })],
    ['header bare x-', config('http://127.0.0.1:3170/x', { header: 'x-' })],
    ['header with a space', config('http://127.0.0.1:3170/x', { header: 'x-a b' })],
    ['relative file', config('http://127.0.0.1:3170/x', { file: 'data.json' })],
    ['file with ..', config('http://127.0.0.1:3170/x', { file: 'C:\\a\\..\\data.json' })],
    ['file not json', config('http://127.0.0.1:3170/x', { file: 'C:\\a\\data.txt' })],
    ['no version', config('http://127.0.0.1:3170/x', { version: undefined })],
    ['version without is', config('http://127.0.0.1:3170/x', { version: { field: 'version' } })],
    ['a stage missing', config('http://127.0.0.1:3170/x', { stages: { ...STAGES, offer: undefined } })],
    ['an unknown stage', config('http://127.0.0.1:3170/x', { stages: { ...STAGES, archived: 'archived' } })],
    ['a stage word with a symbol', config('http://127.0.0.1:3170/x', { stages: { ...STAGES, offer: 'offer; rm' } })],
    ['an empty stage word', config('http://127.0.0.1:3170/x', { stages: { ...STAGES, offer: ' ' } })],
    ['two stages said the same', config('http://127.0.0.1:3170/x', { stages: { ...STAGES, offer: 'Rejected' } })],
    ['an unknown key', config('http://127.0.0.1:3170/x', { extra: 1 })],
    ['not an object', 'http://127.0.0.1:3170/x'],
    ['null', null]
  ]
  for (const [name, raw] of bad) {
    warned.length = 0
    assert.equal(read(raw), null, name)
    assert.equal(warned.length, 1, name)
  }
})

test('hears checks the words only: no file is read and near misses are not heard', async () => {
  const t = await rig(undefined, { deps: { readFile: () => assert.fail('hears must not read the file') } })
  const heard = (text: string): string[] => t.commands.filter((c) => c.hears!(normalise(text))).map((c) => c.id)
  const cases: [string, string][] = [
    ['move acme bank to applied', 'app-change-stage'],
    ['move acme bank to online test', 'app-change-stage'],
    ['set the next step for acme bank to phone screen on monday', 'app-change-next'],
    ['set next step for acme bank to phone screen on monday', 'app-change-next'],
    ['mark the follow-up with dana reed as done', 'app-change-follow-up'],
    ['mark follow up with dana reed done', 'app-change-follow-up'],
    ['follow up with dana reed is done', 'app-change-follow-up'],
    ['followup with dana reed done', 'app-change-follow-up'],
    ['I followed up with dana reed', 'app-change-follow-up'],
    ['followed up with dana reed', 'app-change-follow-up']
  ]
  for (const [text, id] of cases) assert.deepEqual(heard(text), [id], text)
  for (const text of ['move my meeting to friday', 'move acme bank to nowhere', 'set an alarm for eight', 'what time is it', 'next step for acme bank', 'mark acme bank as done']) assert.deepEqual(heard(text), [], text)
})

test('confirm reads back and sends nothing; the read-backs hold firm names so they are marked as data', async () => {
  const t = await rig()
  const stage = await t.asked('move acme bank to applied')
  assert.equal(stage.readBack, 'Move Acme Bank, Analyst, from saved to applied. Undo may not restore every field.')
  const quiet = await t.asked('move acme bank to online test')
  assert.equal(quiet.readBack, 'Move Acme Bank, Analyst, from saved to online test.')
  const away = await t.asked('move birch partners engineer to offer')
  assert.equal(away.readBack, 'Move Birch Partners, Engineer, from interview to offer. Undo may not restore every field.')
  const next = await t.asked('set the next step for acme bank to phone screen on 8 december')
  assert.equal(next.readBack, 'Set the next step for Acme Bank, Analyst, to phone screen on Tuesday 8 December 2026.')
  const follow = await t.asked('mark the follow up with dana reed as done')
  assert.equal(follow.readBack, "Mark the follow-up with Dana Reed at Acme Bank as done. This can't be undone by voice.")
  const noFirm = await t.asked('followed up with fay')
  assert.equal(noFirm.readBack, "Mark the follow-up with Fay Stone as done. This can't be undone by voice.")
  for (const c of [stage, quiet, away, next, follow, noFirm]) assert.equal(c.data, true)
  assert.equal(t.stub.seen.length, 0)
})

test('openers and a raw sentence are accepted', async () => {
  const t = await rig()
  const c = await t.asked('Hey Jarvis, can you move Acme Bank to Applied, please?')
  assert.match(c.readBack, /^Move Acme Bank, Analyst, from saved to applied/)
  assert.match((await t.asked('Jarvis, set the next step for ACME BANK to Phone Screen on 8th Dec.')).readBack, /^Set the next step for Acme Bank, Analyst, to phone screen on Tuesday 8 December 2026/)
})

test('refusals send nothing: unknown, two matches, same stage, interview to interview, no follow-up', async () => {
  const t = await rig()
  const r = async (text: string): Promise<string> => (await t.refused(text)).say
  assert.equal(await r('move zebra corp to applied'), "I can't find zebra corp in Desk.")
  assert.equal(await r('move birch partners to offer'), 'Birch Partners has 2 applications: Analyst, Engineer. Say which, with the role.')
  assert.equal(await r('move acme bank to saved'), 'Acme Bank is already at saved.')
  assert.equal(await r('move birch partners analyst to applied'), 'Birch Partners is already at applied.')
  assert.equal(await r('move birch partners engineer to interview'), 'Use the app to add an interview round.')
  assert.equal(await r('mark the follow up with eli as done'), 'Eli Moss has no follow-up set.')
  assert.equal(await r('mark the follow up with dana as done'), '2 contacts match: Dana Reed at Acme Bank, Dana Park at Birch Partners. Say which, with the full name.')
  assert.equal(await r('mark the follow up with zed as done'), "I can't find zed in Desk.")
  assert.equal(await r('set the next step for birch partners to call on friday'), 'Birch Partners has 2 applications: Analyst, Engineer. Say which, with the role.')
  assert.equal(t.stub.seen.length, 0)
  for (const text of ['move birch partners to offer', 'move acme bank to saved', 'mark the follow up with eli as done']) assert.equal((await t.refused(text)).data, true, text)
  assert.equal(t.stub.seen.length, 0)
})

test('a name or role said either way finds the one application', async () => {
  const t = await rig()
  for (const said of ['birch partners engineer', 'engineer at birch partners']) assert.match((await t.asked(`move ${said} to offer`)).readBack, /^Move Birch Partners, Engineer, from interview to offer/)
  assert.match((await t.asked('mark the follow up with dana park as done')).readBack, /^Mark the follow-up with Dana Park at Birch Partners/)
  assert.match((await t.asked('mark the follow up with dana park at birch partners as done')).readBack, /^Mark the follow-up with Dana Park at Birch Partners/)
})

test('spoken symbols never reach a request: they find nothing, or are stripped from the next step', async () => {
  const t = await rig((b) => ok(view('a1'), view('a1', { nextEvent: b.nextEvent, nextEventOn: b.nextEventOn })))
  assert.equal((await t.refused('move acme "; & | $( ) ../ to applied')).say.startsWith("I can't find"), true)
  assert.equal((await t.refused('mark the follow up with zed ../ as done')).say.startsWith("I can't find"), true)
  assert.equal(t.stub.seen.length, 0)
  const c = await t.asked('set the next step for acme bank to call "; & | $( x ) ../ back on 8 december')
  await c.apply()
  assert.equal(t.stub.seen.length, 1)
  assert.deepEqual(t.stub.seen[0].body, { change: 'next-step', id: 'a1', nextEvent: 'call x back', nextEventOn: '2026-12-08' })
})

test('next step text: at most 8 words and 60 characters', async () => {
  const t = await rig()
  assert.equal((await t.refused('set the next step for acme bank to one two three four five six seven eight nine on friday')).say, 'Say a shorter next step.')
  assert.equal((await t.refused(`set the next step for acme bank to ${'x'.repeat(61)} on friday`)).say, 'Say a shorter next step.')
  await t.asked('set the next step for acme bank to one two three four five six seven eight on friday')
  assert.equal(t.stub.seen.length, 0)
})

test('next step: a name that could be split two ways is asked again, and sends nothing', async () => {
  const t = await rig()
  const p = await t.refused('set the next step for gamma to review to delta on 8 december')
  assert.match(p.say, /say it again/i)
  assert.equal(t.stub.seen.length, 0)
  assert.match((await t.asked('set the next step for gamma to call on 8 december')).readBack, /^Set the next step for Gamma, Clerk, to call on/)
})

test('dates are worked out in code, in London time', async () => {
  const table: [string, string, string][] = [
    ['today', '2026-11-27', 'Friday 27 November 2026'],
    ['tomorrow', '2026-11-28', 'Saturday 28 November 2026'],
    ['friday', '2026-12-04', 'Friday 4 December 2026'],
    ['monday', '2026-11-30', 'Monday 30 November 2026'],
    ['8 december', '2026-12-08', 'Tuesday 8 December 2026'],
    ['december 8', '2026-12-08', 'Tuesday 8 December 2026'],
    ['8th december', '2026-12-08', 'Tuesday 8 December 2026'],
    ['the 8th of december', '2026-12-08', 'Tuesday 8 December 2026'],
    ['eighth of december', '2026-12-08', 'Tuesday 8 December 2026'],
    ['8 dec', '2026-12-08', 'Tuesday 8 December 2026'],
    ['dec 8th', '2026-12-08', 'Tuesday 8 December 2026'],
    ['december 8 2026', '2026-12-08', 'Tuesday 8 December 2026'],
    ['thirty first of december', '2026-12-31', 'Thursday 31 December 2026'],
    ['27 november', '2026-11-27', 'Friday 27 November 2026'],
    ['26 november', '2027-11-26', 'Friday 26 November 2027'],
    ['1 march', '2027-03-01', 'Monday 1 March 2027'],
    ['29 february', '2028-02-29', 'Tuesday 29 February 2028']
  ]
  const echo: Stub['reply'] = (b) => ok(view('a1'), view('a1', { nextEvent: b.nextEvent, nextEventOn: b.nextEventOn }))
  const t = await rig(echo)
  for (const [said, iso, spoken] of table) {
    const c = await t.asked(`set the next step for acme bank to call on ${said}`)
    assert.equal(c.readBack, `Set the next step for Acme Bank, Analyst, to call on ${spoken}.`, said)
    await c.apply()
    assert.equal(t.stub.seen.at(-1)!.body.nextEventOn, iso, said)
  }

  // Just before midnight in UTC is already tomorrow in London in summer.
  const summer = await rig(echo, { deps: { now: () => new Date('2026-06-30T23:30:00Z') } })
  const rows: [string, string][] = [['today', '2026-07-01'], ['tomorrow', '2026-07-02'], ['wednesday', '2026-07-08'], ['30 june', '2027-06-30'], ['1 july', '2026-07-01']]
  for (const [said, iso] of rows) {
    await (await summer.asked(`set the next step for acme bank to call on ${said}`)).apply()
    assert.equal(summer.stub.seen.at(-1)!.body.nextEventOn, iso, `summer ${said}`)
  }
  // In winter London and UTC agree; the year rolls over.
  const winter = await rig(echo, { deps: { now: () => new Date('2026-12-30T23:30:00Z') } })
  await (await winter.asked('set the next step for acme bank to call on 2 january')).apply()
  assert.equal(winter.stub.seen.at(-1)!.body.nextEventOn, '2027-01-02')
  await (await winter.asked('set the next step for acme bank to call on today')).apply()
  assert.equal(winter.stub.seen.at(-1)!.body.nextEventOn, '2026-12-30')
})

test('a date that does not exist, or was not caught, is refused and nothing is sent', async () => {
  const t = await rig()
  for (const said of ['31 february', '31 april', '32 december', 'blah', 'the day after', 'december', '8 december 2020']) {
    const p = await t.refused(`set the next step for acme bank to call on ${said}`)
    assert.match(p.say, /date/i, said)
  }
  assert.equal(t.stub.seen.length, 0)
})

test('the file must read and be the expected version, at the ask and again at the yes', async () => {
  const t = await rig()
  put((d) => (d.version = 5))
  assert.match((await t.refused('move acme bank to applied')).say, /different version/)
  writeFileSync(FILE, '{ not json')
  assert.match((await t.refused('move acme bank to applied')).say, /can't read/)
  rmSync(FILE)
  assert.match((await t.refused('mark the follow up with dana reed as done')).say, /can't read/)
  put((d) => (row(d, 'a1').id = 'a1"; drop'))
  assert.equal((await t.refused('move acme bank to applied')).say.includes('drop'), false)
  assert.equal(t.stub.seen.length, 0)
})

test('an id that is not plain is never sent', async () => {
  const t = await rig()
  for (const id of ['a1"; x', '../a1', 'a 1', '', 'x'.repeat(81)]) {
    put((d) => (row(d, 'a1').id = id))
    const p = await t.refused('move acme bank to applied')
    assert.equal(p.kind, 'refuse')
  }
  assert.equal(t.stub.seen.length, 0)
})

test('stale at the yes: a changed or removed entry sends nothing', async () => {
  const t = await rig()
  const edits: [string, (d: Json) => void][] = [
    ['stage', (d) => (row(d, 'a1').stage = 'applied')],
    ['next step', (d) => (row(d, 'a1').nextEvent = 'something else')],
    ['date', (d) => (row(d, 'a1').nextEventOn = '2026-12-05')],
    ['removed', (d) => (d.store.applications = d.store.applications.filter((a: Json) => a.id !== 'a1'))]
  ]
  for (const [name, edit] of edits) {
    put()
    const c = await t.asked('move acme bank to online test')
    put(edit)
    const done = await c.apply()
    assert.equal(done.say, 'Acme Bank changed since I read it, so I sent nothing.', name)
    assert.equal(done.undo, undefined)
    assert.equal(done.data, true)
  }
  for (const edit of [(d: Json) => (row(d, 'c1').followUpOn = '2026-12-09'), (d: Json) => (row(d, 'c1').followUpOn = null)]) {
    put()
    const c = await t.asked('mark the follow up with dana reed as done')
    put(edit)
    assert.match((await c.apply()).say, /changed since I read it, so I sent nothing/)
  }
  put()
  const n = await t.asked('set the next step for acme bank to call on friday')
  put((d) => (row(d, 'a1').nextEventOn = null))
  assert.match((await n.apply()).say, /changed since/)
  assert.equal(t.stub.seen.length, 0)
})

test('the app is sent only what it needs: the exact headers and body, one request per change', async () => {
  const t = await rig((b) => (b.change === 'stage' ? ok(view('a1'), view('a1', { stage: 'applied', appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null })) : b.change === 'next-step' ? ok(view('a1'), view('a1', { nextEvent: 'phone screen', nextEventOn: '2026-12-08' })) : ok(view('c1'), view('c1', { followUpOn: null }))))
  const stage = await (await t.asked('move acme bank to applied')).apply()
  assert.deepEqual(t.stub.seen[0].body, { change: 'stage', id: 'a1', stage: 'applied' })
  assert.equal(stage.say, 'Done: Acme Bank is now at applied.')
  assert.equal(stage.result, 'ok')
  assert.equal(stage.data, true)
  const next = await (await t.asked('set the next step for acme bank to phone screen on 8 december')).apply()
  assert.deepEqual(t.stub.seen[1].body, { change: 'next-step', id: 'a1', nextEvent: 'phone screen', nextEventOn: '2026-12-08' })
  assert.equal(next.say, 'Done: the next step for Acme Bank is phone screen on Tuesday 8 December 2026.')
  const follow = await (await t.asked('mark the follow up with dana reed as done')).apply()
  assert.deepEqual(t.stub.seen[2].body, { change: 'follow-up-done', id: 'c1' })
  assert.equal(follow.say, "Done: the follow-up with Dana Reed is marked done. This can't be undone by voice.")
  assert.equal(follow.undo, undefined)
  assert.equal(follow.data, true)
  assert.equal(t.stub.seen.length, 3)
  // Nothing a browser would add, and nothing else.
  for (const { rawHeaders } of t.stub.seen) {
    const names = rawHeaders.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase())
    for (const n of names) assert.ok(['host', 'content-type', 'content-length', HEADER, 'connection'].includes(n), n)
    assert.ok(names.includes(HEADER) && names.includes('content-type') && names.includes('content-length'))
  }
})

test('an answer that does not match what was asked is not reported as done, and has no undo', async () => {
  const t = await rig(() => ok(view('a1'), view('a1', { stage: 'offer' })))
  const done = await (await t.asked('move acme bank to applied')).apply()
  assert.doesNotMatch(done.say, /^Done/)
  assert.equal(done.undo, undefined)
  assert.equal(t.stub.seen.length, 1)
})

test('stage undo: asked again, checked against the file, and says what did not come back', async () => {
  const afterApplied = (d: Json): void => {
    Object.assign(row(d, 'a1'), { stage: 'applied', appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null })
  }
  const t = await rig((b, n) => (n === 1 ? ok(view('a1'), view('a1', { stage: 'applied', appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null })) : ok(view('a1', { stage: 'applied', appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null }), view('a1', { stage: b.stage, appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null }))))
  const done = await (await t.asked('move acme bank to applied')).apply()
  assert.ok(done.undo)
  assert.equal(done.undo.readBack, 'Move Acme Bank, Analyst, back from applied to saved.')
  assert.equal(done.undo.data, true)
  put(afterApplied) // the app wrote it
  const undone = await done.undo.apply()
  assert.deepEqual(t.stub.seen[1].body, { change: 'stage', id: 'a1', stage: 'saved' })
  assert.equal(undone.say, 'Done: Acme Bank is back at saved, but the applied date and the next step did not come back.')
  assert.equal(undone.undo, undefined)
  assert.equal(undone.data, true)
  assert.equal(t.stub.seen.length, 2)
})

test('stage undo says nothing is missing when everything came back', async () => {
  const t = await rig((b, n) => (n === 1 ? ok(view('a1'), view('a1', { stage: 'applied' })) : ok(view('a1', { stage: 'applied' }), view('a1', { stage: b.stage }))))
  const done = await (await t.asked('move acme bank to applied')).apply()
  put((d) => (row(d, 'a1').stage = 'applied'))
  assert.equal((await done.undo!.apply()).say, 'Done: Acme Bank is back at saved.')
})

test('stage undo sends nothing when the entry has moved on since', async () => {
  const t = await rig(GOOD_STAGE())
  const done = await (await t.asked('move acme bank to applied')).apply()
  put((d) => Object.assign(row(d, 'a1'), { stage: 'interview', appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null }))
  const undone = await done.undo!.apply()
  assert.match(undone.say, /changed since/)
  assert.equal(t.stub.seen.length, 1)
})

test('stage undo is never offered when nothing changed, and never sends the stage it is already at', async () => {
  const same = await rig(() => ok(view('a1'), view('a1')))
  const done = await (await same.asked('move acme bank to online test')).apply()
  assert.equal(done.undo, undefined)
})

test('next step undo puts the old text and date back, or empty strings when there were none', async () => {
  const t = await rig((b, n) => (n % 2 === 1 ? ok(view('a1'), view('a1', { nextEvent: b.nextEvent, nextEventOn: b.nextEventOn })) : ok(view('a1'), view('a1', { nextEvent: b.nextEvent || null, nextEventOn: b.nextEventOn || null }))))
  const done = await (await t.asked('set the next step for acme bank to phone screen on 8 december')).apply()
  assert.equal(done.undo!.readBack, 'Put the next step for Acme Bank, Analyst, back to applications close on Friday 4 December 2026.')
  put((d) => Object.assign(row(d, 'a1'), { nextEvent: 'phone screen', nextEventOn: '2026-12-08' }))
  const undone = await done.undo!.apply()
  assert.deepEqual(t.stub.seen[1].body, { change: 'next-step', id: 'a1', nextEvent: 'applications close', nextEventOn: '2026-12-04' })
  assert.match(undone.say, /^Done: /)
  assert.equal(undone.undo, undefined)

  // An application with no next step: undo sends empty strings together (the app clears both on that).
  const e = await rig((b) => ok(view('a2'), view('a2', { nextEvent: b.nextEvent, nextEventOn: b.nextEventOn })))
  const set = await (await e.asked('set the next step for birch partners analyst to call on friday')).apply()
  assert.equal(set.undo!.readBack, 'Clear the next step for Birch Partners, Analyst.')
  put((d) => Object.assign(row(d, 'a2'), { nextEvent: 'call', nextEventOn: '2026-12-04' }))
  await set.undo!.apply()
  assert.deepEqual(e.stub.seen[1].body, { change: 'next-step', id: 'a2', nextEvent: '', nextEventOn: '' })
})

test('next step undo sends nothing when the entry changed since', async () => {
  const t = await rig((b) => ok(view('a1'), view('a1', { nextEvent: b.nextEvent, nextEventOn: b.nextEventOn })))
  const done = await (await t.asked('set the next step for acme bank to phone screen on 8 december')).apply()
  put() // the file is not as the change left it
  assert.match((await done.undo!.apply()).say, /changed since/)
  assert.equal(t.stub.seen.length, 1)
})

test('no answer: one request, never resent, and the file says what happened', async () => {
  const modes: [string, Stub['reply']][] = [
    ['hang', () => 'hang'],
    ['reset', () => 'reset'],
    ['500', () => ({ status: 500, json: { ok: false, error: 'It failed and may be partly saved. secret detail' } })]
  ]
  for (const [name, reply] of modes) {
    const t = await rig(reply, { deps: { timeoutMs: 150 } })
    const c = await t.asked('move acme bank to online test')
    const done = await c.apply()
    const expected = name === '500' ? 'Desk reported an error and nothing changed.' : "Desk didn't answer and hasn't saved it yet. It may still save it, so check the app before trying again."
    assert.equal(done.say, expected, name)
    assert.equal(t.stub.seen.length, 1, name)
    assert.equal(done.undo, undefined)
    assert.equal(done.say.includes('secret'), false)

    // The app wrote it, then did not answer.
    const saved = await rig((b) => (put((d) => Object.assign(row(d, 'a1'), { stage: b.stage })), reply(b, 1)), { deps: { timeoutMs: 150 } })
    const done2 = await (await saved.asked('move acme bank to online test')).apply()
    const lead = name === '500' ? 'Desk reported an error' : "Desk didn't answer"
    assert.equal(done2.say, `${lead}, but the change is saved.`, name)
    assert.equal(saved.stub.seen.length, 1, name)
    assert.equal(done2.undo, undefined)

    // Something else changed it.
    const other = await rig((b) => (put((d) => Object.assign(row(d, 'a1'), { nextEvent: 'other' })), reply(b, 1)), { deps: { timeoutMs: 150 } })
    const done3 = await (await other.asked('move acme bank to online test')).apply()
    assert.equal(done3.say, `${lead}; check the app.`, name)
    assert.equal(other.stub.seen.length, 1, name)
  }
  // A 500 that saved only part of a stage change (appliedOn) is not "nothing changed".
  const part = await rig((b) => (put((d) => Object.assign(row(d, 'a1'), { appliedOn: '2026-01-02' })), { status: 500, json: { ok: false, error: b.change } }))
  assert.equal((await (await part.asked('move acme bank to online test')).apply()).say, 'Desk reported an error; check the app.')
  assert.equal(part.stub.seen.length, 1)
})

test('no answer to a follow-up or a next step reads the file the same way', async () => {
  const t = await rig(() => (put((d) => (row(d, 'c1').followUpOn = null)), 'hang'), { deps: { timeoutMs: 150 } })
  assert.equal((await (await t.asked('mark the follow up with dana reed as done')).apply()).say, "Desk didn't answer, but the change is saved.")
  const n = await rig((b) => (put((d) => Object.assign(row(d, 'a1'), { nextEvent: b.nextEvent, nextEventOn: b.nextEventOn })), 'hang'), { deps: { timeoutMs: 150 } })
  assert.equal((await (await n.asked('set the next step for acme bank to call on friday')).apply()).say, "Desk didn't answer, but the change is saved.")
  assert.equal(n.stub.seen.length, 1)
})

test('the app is not running: nothing changed, one try', async () => {
  const t = await rig(() => ok({}, {}), { down: true })
  const done = await (await t.asked('move acme bank to applied')).apply()
  assert.equal(done.say, "Desk isn't running, so nothing changed.")
  assert.equal(done.undo, undefined)
  assert.equal(t.stub.seen.length, 0)
})

test('refusals from the app are said in fixed words, never the app\'s own, and have no undo', async () => {
  const cases: [number, string][] = [
    [400, 'Desk refused that change.'],
    [404, "Desk couldn't find that entry, or isn't in local mode."],
    [409, 'Desk says that entry changed, so nothing was saved.'],
    [403, 'Desk refused the request.'],
    [415, 'Desk refused the request.'],
    [418, 'Desk refused the request.']
  ]
  for (const [status, say] of cases) {
    const t = await rig(() => ({ status, json: { ok: false, error: 'Secret detail from the app.' } }))
    const done = await (await t.asked('move acme bank to online test')).apply()
    assert.equal(done.say, say, String(status))
    assert.equal(done.undo, undefined, String(status))
    assert.equal(t.stub.seen.length, 1, String(status))
  }
})

test('the stand-in refuses what a browser would send; postChange sends none of it', async () => {
  const stub = await startStub(() => ({ status: 200, json: { ok: true } }))
  const cfg = { url: stub.url, header: HEADER }
  const good = await postChange(cfg, { change: 'follow-up-done', id: 'c1' }, 2000)
  assert.deepEqual(good, { kind: 'status', code: 200, json: { ok: true } })
  const wrong = await postChange({ ...cfg, header: 'x-other' }, { change: 'follow-up-done', id: 'c1' }, 2000)
  assert.equal(wrong.kind === 'status' && wrong.code, 403)
  const h = stub.seen[0].headers
  assert.equal(h.host, new URL(stub.url).host)
  for (const bad of ['origin', 'cookie', 'sec-fetch-site', 'sec-fetch-mode', 'referer', 'authorization']) assert.equal(bad in h, false, bad)
})

test('postChange result kinds: refused, timeout, reset and a non-json answer', async () => {
  const hang = await startStub(() => 'hang')
  assert.deepEqual(await postChange({ url: hang.url, header: HEADER }, { change: 'x' }, 100), { kind: 'timeout' })
  assert.equal(hang.seen.length, 1)
  const reset = await startStub(() => 'reset')
  assert.deepEqual(await postChange({ url: reset.url, header: HEADER }, { change: 'x' }, 2000), { kind: 'reset' })
  assert.equal(reset.seen.length, 1)
  const closed = await startStub(() => 'hang')
  await closed.close()
  assert.deepEqual(await postChange({ url: closed.url, header: HEADER }, { change: 'x' }, 2000), { kind: 'refused' })
  const text = await startStub(() => ({ status: 200, json: undefined }))
  assert.deepEqual(await postChange({ url: text.url, header: HEADER }, { change: 'x' }, 2000), { kind: 'status', code: 200, json: null })
})

test('apply takes a result from the injected post and file reader, so core can be tested without a server', async () => {
  const sent: unknown[] = []
  const deps: Partial<ChangeDeps> = { post: (_cfg, body) => (sent.push(body), Promise.resolve({ kind: 'status', code: 200, json: { ok: true, before: view('a1'), after: view('a1', { stage: 'applied' }) } })) }
  const t = await rig(undefined, { deps })
  const done: Done = await (await t.asked('move acme bank to applied')).apply()
  assert.equal(done.say, 'Done: Acme Bank is now at applied.')
  assert.equal(sent.length, 1)
  assert.equal(t.stub.seen.length, 0)
})

// ---- the app's change key: a made-up token in a temp file ----
const KEY_DIR = join(DIR, 'desk-app')
const KEY_FILE = join(KEY_DIR, 'private', 'local-change-token')
const TOKEN_HEADER = 'x-test-token'
const TOKEN = 'made-up-token-0123456789abcdef'
const WITH_KEY = { token: { header: TOKEN_HEADER, folder: KEY_DIR, file: 'private\\local-change-token' } }
const putKey = (text: string | null): void => {
  rmSync(KEY_FILE, { force: true })
  if (text === null) return
  mkdirSync(join(KEY_DIR, 'private'), { recursive: true })
  writeFileSync(KEY_FILE, text)
}
const NO_KEY = "Desk's change key isn't available, so nothing changed."

test('the change key is read fresh for each change, sent in its header, and never said', async () => {
  putKey(`${TOKEN}\r\n`)
  const t = await rig((b, n) => (n === 1 ? GOOD_STAGE()(b, n) : ok(view('a1', { stage: 'online_test' }), view('a1', { stage: 'saved' }))), { changes: WITH_KEY })
  const done = await (await t.asked('move acme bank to online test')).apply()
  assert.equal(t.stub.seen[0].headers[TOKEN_HEADER], TOKEN)
  assert.equal(t.stub.seen[0].headers[HEADER], '1')
  assert.equal(JSON.stringify(t.stub.seen[0].body).includes(TOKEN), false)
  assert.equal(done.say.includes(TOKEN), false)
  // The key changes; the undo reads it again.
  putKey('second-made-up-token\nignored second line')
  put((d) => Object.assign(row(d, 'a1'), { stage: 'online_test', appliedOn: '2026-11-27', nextEvent: null, nextEventOn: null }))
  await done.undo!.apply()
  assert.equal(t.stub.seen[1].headers[TOKEN_HEADER], 'second-made-up-token')
})

test('no change key, an empty or odd one, or a 401: said plainly and nothing else is sent', async () => {
  for (const key of [null, '', '  \n', 'two words', 'bad\u0000char']) {
    putKey(key)
    const t = await rig(GOOD_STAGE(), { changes: WITH_KEY })
    const done = await (await t.asked('move acme bank to online test')).apply()
    assert.equal(done.say, NO_KEY, JSON.stringify(key))
    assert.equal(done.result, 'no-key')
    assert.equal(t.stub.seen.length, 0, JSON.stringify(key))
  }
  putKey(TOKEN)
  const t = await rig(() => ({ status: 401, json: { ok: false, error: `wrong ${TOKEN}` } }), { changes: WITH_KEY })
  const done = await (await t.asked('move acme bank to online test')).apply()
  assert.equal(done.say, NO_KEY)
  assert.equal(done.undo, undefined)
  assert.equal(t.stub.seen.length, 1)
})

test('config: the token block needs a plain header, a full folder path and a file inside it', () => {
  const url = 'http://127.0.0.1:3170/api/local/change'
  const warned: string[] = []
  assert.ok(readChanges(config(url, WITH_KEY), (w) => warned.push(w)))
  assert.deepEqual(warned, [])
  const bad = [
    { header: 'x-a b', folder: KEY_DIR, file: 'private\\local-change-token' },
    { header: TOKEN_HEADER, folder: 'desk-app', file: 'private\\local-change-token' },
    { header: TOKEN_HEADER, folder: KEY_DIR, file: '..\\elsewhere\\token' },
    { header: TOKEN_HEADER, folder: KEY_DIR, file: 'C:\\elsewhere\\token' },
    { header: TOKEN_HEADER, folder: KEY_DIR, file: 'private\\local-change-token', extra: 1 },
    { header: HEADER, folder: KEY_DIR, file: 'private\\local-change-token' }
  ]
  for (const token of bad) assert.equal(readChanges(config(url, { token }), () => {}), null, JSON.stringify(token))
})
