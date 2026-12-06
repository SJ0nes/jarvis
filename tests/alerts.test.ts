import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { alertLine, createAlertStore, describeAlerts, type Alert, type AlertDeliver, type DeliverResult } from '../src/main/alerts.ts'

// Friday 27 Nov 2026, 12:00 local.
const FRI_NOON = new Date(2026, 10, 27, 12, 0).getTime()
const FAKE_KEY = ['sk', 'ant', 'api03', 'abcdefghijklmnop'].join('-')

function setup(opts: { deliver?: AlertDeliver; file?: string; at?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-alerts-'))
  const file = opts.file ?? path.join(dir, 'sub', 'alerts.json')
  let t = opts.at ?? FRI_NOON
  const sent: { line: string; late: boolean }[] = []
  const logs: string[] = []
  const timers = new Map<number, () => void>()
  let seq = 0
  const deliver: AlertDeliver = opts.deliver ?? (async (line, _a, late) => { sent.push({ line, late }); return { ok: true } })
  const make = () => createAlertStore({
    file,
    deliver,
    log: (l) => logs.push(l),
    now: () => t,
    setTimer: (fn) => { const id = ++seq; timers.set(id, fn); return id },
    clearTimer: (id) => { timers.delete(id as number) }
  })
  return { dir, file, make, sent, logs, timers, at: (ms: number) => { t = ms }, now: () => t }
}

test('set saves, and a new store on the same file lists it', () => {
  const h = setup()
  const r = h.make().set({ time: '17:20', text: 'Call the bank', by: 'director' })
  assert.ok(r.ok)
  assert.equal(r.ok && r.alert.id, 'a1')
  const again = h.make().list()
  assert.equal(again.length, 1)
  assert.equal(again[0].text, 'Call the bank')
  assert.equal(again[0].state, 'pending')
  assert.equal(again[0].nextAt, new Date(2026, 10, 27, 17, 20).getTime())
  // Ids are never reused.
  const s2 = h.make()
  assert.ok(s2.cancel('a1').ok)
  const r2 = s2.set({ time: '18:00', text: 'x', by: 'front' })
  assert.equal(r2.ok && r2.alert.id, 'a2')
})

test('bad input is refused with a reason', () => {
  const s = setup().make()
  assert.deepEqual(s.set({ time: '12:00', text: 'x', by: 'a' }), { ok: false, reason: 'That time has already passed today; give a date.' })
  assert.deepEqual(s.set({ time: '12:00', date: '2026-11-27', text: 'x', by: 'a' }), { ok: false, reason: 'That date and time have passed.' })
  assert.equal(s.set({ time: '25:00', text: 'x', by: 'a' }).ok, false)
  assert.equal(s.set({ time: '9:00', text: 'x', by: 'a' }).ok, false)
  assert.equal(s.set({ time: '09:00', date: '2026-02-30', text: 'x', by: 'a' }).ok, false)
  assert.equal(s.set({ time: '09:00', date: '2028-01-01', text: 'x', by: 'a' }).ok, false)
  assert.equal(s.set({ time: '09:00', date: '2026-11-30', text: '   ', by: 'a' }).ok, false)
  assert.equal(s.set({ time: '09:00', date: '2026-11-30', repeat: 'weekdays', text: 'x', by: 'a' }).ok, false)
  assert.equal(s.list().length, 0)
})

test('a weekday alert set on Friday evening first fires on Monday', () => {
  const s = setup().make()
  const r = s.set({ time: '18:00', repeat: 'weekdays', text: 'Stand up', by: 'front' })
  assert.ok(r.ok)
  // Friday 18:00 is still ahead of Friday noon.
  assert.equal(r.ok && r.alert.nextAt, new Date(2026, 10, 27, 18, 0).getTime())
  const h = setup({ at: new Date(2026, 10, 27, 19, 0).getTime() })
  const r2 = h.make().set({ time: '18:00', repeat: 'weekdays', text: 'Stand up', by: 'front' })
  assert.equal(r2.ok && r2.alert.nextAt, new Date(2026, 10, 30, 18, 0).getTime())
})

test('text over 300 is refused, never cut, and a key-like value is hidden', () => {
  const s = setup().make()
  assert.deepEqual(s.set({ time: '17:00', text: 'a'.repeat(301), by: 'a' }), { ok: false, reason: 'Text is 301 characters; the most is 300.' })
  const r = s.set({ time: '17:00', text: `use ${FAKE_KEY} now`, by: 'a' })
  assert.ok(r.ok)
  assert.ok(r.ok && !r.alert.text.includes(FAKE_KEY) && r.alert.text.includes('[hidden]'))
})

test('after a restart an alert 5 minutes overdue goes out late, one 20 minutes overdue is dropped', async () => {
  const h = setup()
  const first = h.make()
  assert.ok(first.set({ time: '13:00', text: 'late one', by: 'a' }).ok)
  assert.ok(first.set({ time: '14:00', text: 'dropped one', by: 'a' }).ok)
  // "Restart": Jarvis is off; at 13:05 the first is 5 min overdue, the second not yet due.
  h.at(new Date(2026, 10, 27, 13, 5).getTime())
  const second = h.make()
  second.start()
  await second.tick()
  assert.deepEqual(h.sent, [{ line: 'Alert (late, due 13:00): late one', late: true }])
  second.stop()
  // Next restart at 14:20: the second is 20 min overdue.
  h.at(new Date(2026, 10, 27, 14, 20).getTime())
  const third = h.make()
  third.start()
  await third.tick()
  assert.equal(h.sent.length, 1)
  assert.ok(h.logs.includes('Alert a2 dropped: due 14:00 27 Nov, Jarvis was off or asleep'))
  const dropped = third.list().find((a) => a.id === 'a2') as Alert
  assert.equal(dropped.state, 'dropped')
  assert.equal(dropped.nextAt, null)
  assert.equal(dropped.lastResult, 'dropped: Jarvis was off or asleep at 14:00 27 Nov')
  third.stop()
})

test('an alert on time goes out without the late note, and is kept as sent', async () => {
  const h = setup()
  const s = h.make()
  s.set({ time: '13:00', text: 'on time', by: 'a' })
  h.at(new Date(2026, 10, 27, 13, 0, 20).getTime())
  await s.tick()
  assert.deepEqual(h.sent, [{ line: 'Alert: on time', late: false }])
  const a = s.list()[0]
  assert.equal(a.state, 'sent')
  assert.equal(a.lastResult, 'sent')
  assert.ok(h.logs.includes('Alert a1 sent'))
  await s.tick()
  assert.equal(h.sent.length, 1)
})

test('a failed delivery is kept as failed with the reason; a throwing deliver becomes failed', async () => {
  const results: (DeliverResult | 'throw')[] = [{ ok: false, reason: 'Could not reach Discord.' }, 'throw']
  const h = setup({ deliver: async () => { const r = results.shift() as DeliverResult | 'throw'; if (r === 'throw') throw new Error('boom'); return r } })
  const s = h.make()
  s.set({ time: '13:00', text: 'one', by: 'a' })
  s.set({ time: '13:00', text: 'two', by: 'a' })
  h.at(new Date(2026, 10, 27, 13, 0, 5).getTime())
  await s.tick()
  const [a, b] = s.list().sort((x, y) => x.id.localeCompare(y.id))
  assert.equal(a.state, 'failed')
  assert.equal(a.lastResult, 'failed: Could not reach Discord.')
  assert.equal(b.state, 'failed')
  assert.equal(b.lastResult, 'failed: send error')
  assert.ok(h.logs.includes('Alert a1 failed: Could not reach Discord.'))
  assert.ok(h.logs.every((l) => !l.includes('one') && !l.includes('two')))
})

test('a weekday alert stays pending after sending and rolls to the next weekday', async () => {
  const h = setup()
  const s = h.make()
  s.set({ time: '13:00', repeat: 'weekdays', text: 'daily', by: 'a' })
  h.at(new Date(2026, 10, 27, 13, 0, 10).getTime())
  await s.tick()
  const a = s.list()[0]
  assert.equal(a.state, 'pending')
  assert.equal(a.lastResult, 'sent')
  assert.equal(a.nextAt, new Date(2026, 10, 30, 13, 0).getTime())
  h.at(new Date(2026, 10, 30, 13, 0, 5).getTime())
  await s.tick()
  assert.equal(h.sent.length, 2)
  assert.equal(s.list()[0].nextAt, new Date(2026, 11, 1, 13, 0).getTime())
})

test('two overlapping ticks send once', async () => {
  let calls = 0
  const h = setup({ deliver: async () => { calls++; await new Promise((r) => setImmediate(r)); return { ok: true } } })
  const s = h.make()
  s.set({ time: '13:00', text: 'once only', by: 'a' })
  h.at(new Date(2026, 10, 27, 13, 0, 5).getTime())
  await Promise.all([s.tick(), s.tick()])
  assert.equal(calls, 1)
})

test('start looks at once, then re-arms a timer after each tick; stop clears it', async () => {
  const h = setup()
  const s = h.make()
  s.set({ time: '13:00', text: 'timed', by: 'a' })
  h.at(new Date(2026, 10, 27, 13, 0, 5).getTime())
  s.start()
  await new Promise((r) => setImmediate(r))
  assert.equal(h.sent.length, 1)
  assert.equal(h.timers.size, 1)
  s.stop()
  assert.equal(h.timers.size, 0)
})

test('cancel: unknown, pending, and already finished', () => {
  const s = setup().make()
  assert.deepEqual(s.cancel('a9'), { ok: false, reason: 'No alert a9.' })
  s.set({ time: '17:00', text: 'x', by: 'a' })
  const r = s.cancel('a1')
  assert.ok(r.ok && r.alert.state === 'cancelled' && r.alert.nextAt === null)
  assert.deepEqual(s.cancel('a1'), { ok: false, reason: 'Alert a1 is already cancelled.' })
})

test('a corrupt file is moved to .bad, logged, and the store starts empty', () => {
  const h = setup()
  fs.mkdirSync(path.dirname(h.file), { recursive: true })
  fs.writeFileSync(h.file, '{ not json')
  const s = h.make()
  assert.deepEqual(s.list(), [])
  assert.ok(fs.existsSync(`${h.file}.bad`))
  assert.equal(h.logs.length, 1)
  assert.ok(s.set({ time: '17:00', text: 'x', by: 'a' }).ok)
})

test('old finished alerts are pruned on save', () => {
  const h = setup()
  const s = h.make()
  s.set({ time: '13:00', text: 'old', by: 'a' })
  s.cancel('a1')
  h.at(FRI_NOON + 8 * 86_400_000)
  s.set({ time: '23:00', date: '2026-12-05', text: 'new', by: 'a' })
  assert.deepEqual(s.list().map((a) => a.id), ['a2'])
})

const at = (d: number, hh: number, mm: number, mo = 10): number => new Date(2026, mo, d, hh, mm).getTime()

test('a weekday alert missed over a weekend goes out late on Monday and the older runs are logged as dropped', async () => {
  const h = setup({ at: at(27, 8, 0) })
  const s = h.make()
  assert.ok(s.set({ time: '09:00', repeat: 'weekdays', text: 'standup', by: 'a' }).ok)
  assert.equal(s.list()[0].nextAt, at(27, 9, 0))
  h.at(at(30, 9, 5))
  const s2 = h.make()
  await s2.tick()
  assert.deepEqual(h.sent, [{ line: 'Alert (late, due 09:00): standup', late: true }])
  const a = s2.list()[0]
  assert.equal(a.state, 'pending')
  assert.equal(a.lastResult, 'sent late')
  assert.equal(a.nextAt, at(1, 9, 0, 11))
  assert.ok(h.logs.some((l) => l.includes('a1') && l.includes('dropped')))
})

test('a weekday alert missed by more than the window on Monday is dropped and rolled on', async () => {
  const h = setup({ at: at(27, 8, 0) })
  h.make().set({ time: '09:00', repeat: 'weekdays', text: 'standup', by: 'a' })
  h.at(at(30, 9, 30))
  const s = h.make()
  await s.tick()
  assert.equal(h.sent.length, 0)
  const a = s.list()[0]
  assert.equal(a.nextAt, at(1, 9, 0, 11))
  assert.ok(a.lastResult?.startsWith('dropped: Jarvis was off or asleep'))
})

test('the drop reason says off or asleep', async () => {
  const h = setup()
  h.make().set({ time: '13:00', text: 'x', by: 'a' })
  h.at(at(27, 14, 0))
  const s = h.make()
  await s.tick()
  assert.equal(s.list()[0].lastResult, 'dropped: Jarvis was off or asleep at 13:00 27 Nov')
})

test('a read error other than a missing file leaves the store unloaded and never overwrites the file', () => {
  const h = setup()
  fs.mkdirSync(h.file, { recursive: true }) // reading a directory fails with EISDIR, not a parse error
  const s = h.make()
  assert.deepEqual(s.list(), [])
  assert.deepEqual(s.set({ time: '17:00', text: 'x', by: 'a' }), { ok: false, reason: 'Could not read the alerts file just now; try again.' })
  assert.ok(fs.statSync(h.file).isDirectory())
  assert.equal(fs.existsSync(`${h.file}.bad`), false)
  assert.equal(h.logs.length, 1)
  // The file becomes readable: the next call loads it.
  fs.rmSync(h.file, { recursive: true })
  fs.writeFileSync(h.file, JSON.stringify({ version: 1, seq: 4, alerts: [] }))
  const r = s.set({ time: '17:00', text: 'x', by: 'a' })
  assert.equal(r.ok && r.alert.id, 'a5')
})

test('an alert still marked as sending after a crash is never resent', async () => {
  const h = setup()
  const first = h.make()
  first.set({ time: '13:00', text: 'once', by: 'a' })
  first.set({ time: '13:00', repeat: 'weekdays', text: 'daily', by: 'a' })
  const body = JSON.parse(fs.readFileSync(h.file, 'utf8'))
  for (const a of body.alerts) a.sendingAt = at(27, 13, 0)
  fs.writeFileSync(h.file, JSON.stringify(body))
  h.at(at(27, 13, 1))
  const s = h.make()
  await s.tick()
  assert.equal(h.sent.length, 0)
  const [one, daily] = s.list().sort((x, y) => x.id.localeCompare(y.id))
  assert.equal(one.state, 'sent')
  assert.equal(one.lastResult, 'may have been sent (Jarvis stopped during the send)')
  assert.equal(daily.state, 'pending')
  assert.equal(daily.lastResult, 'may have been sent (Jarvis stopped during the send)')
  assert.equal(daily.nextAt, at(30, 13, 0))
  assert.equal('sendingAt' in one || 'sendingAt' in daily, false)
  assert.ok(h.logs.some((l) => l.includes('a1')) && h.logs.some((l) => l.includes('a2')))
})

test('the marker is saved before sending and cleared after', async () => {
  let during: Alert | undefined
  const h = setup()
  const make = () => createAlertStore({
    file: h.file, log: () => undefined, now: h.now,
    deliver: async () => { during = (JSON.parse(fs.readFileSync(h.file, 'utf8')).alerts as Alert[])[0]; return { ok: true } }
  })
  const s = make()
  s.set({ time: '13:00', text: 'x', by: 'a' })
  h.at(at(27, 13, 0))
  await s.tick()
  assert.equal(typeof during?.sendingAt, 'number')
  assert.equal('sendingAt' in (JSON.parse(fs.readFileSync(h.file, 'utf8')).alerts[0]), false)
})

test('cancel during a send is refused and leaves the alert alone', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => { release = r })
  const h = setup({ deliver: async () => { await gate; return { ok: true } } })
  const s = h.make()
  s.set({ time: '13:00', text: 'x', by: 'a' })
  h.at(at(27, 13, 0))
  const p = s.tick()
  assert.deepEqual(s.cancel('a1'), { ok: false, reason: 'a1 is being sent right now; too late to cancel.' })
  release()
  await p
  assert.equal(s.list()[0].state, 'sent')
})

test('spam limits: pending, weekday and per-day counts are refused with a reason', () => {
  const h = setup()
  const s = h.make()
  for (let i = 0; i < 20; i++) assert.ok(s.set({ time: `${pad2(i)}:30`, date: '2026-12-01', text: `n${i}`, by: 'a' }).ok)
  const r = s.set({ time: '21:30', date: '2026-12-01', text: 'n', by: 'a' })
  assert.ok(!r.ok && r.reason.includes('20 pending'))
  // Weekday limit.
  const w = setup().make()
  for (let i = 0; i < 10; i++) assert.ok(w.set({ time: `${pad2(i)}:30`, repeat: 'weekdays', text: `w${i}`, by: 'a' }).ok)
  const wr = w.set({ time: '21:30', repeat: 'weekdays', text: 'w', by: 'a' })
  assert.ok(!wr.ok && wr.reason.includes('10 pending weekday'))
  // 24 hour limit counts cancelled ones too, and ages out.
  const d = setup()
  const ds = d.make()
  for (let i = 0; i < 30; i++) {
    assert.ok(ds.set({ time: '23:00', date: '2026-12-01', text: `d${i}`, by: 'a' }).ok)
    assert.ok(ds.cancel(`a${i + 1}`).ok)
  }
  const dr = ds.set({ time: '23:00', date: '2026-12-01', text: 'd', by: 'a' })
  assert.ok(!dr.ok && dr.reason.includes('30 alerts'))
  d.at(FRI_NOON + 25 * 3_600_000)
  assert.ok(ds.set({ time: '23:00', date: '2026-12-01', text: 'd', by: 'a' }).ok)
})

function pad2(n: number): string { return String(n).padStart(2, '0') }

test('at most 5 alerts are sent in one tick; the rest go on the next tick without being dropped', async () => {
  const h = setup()
  const s = h.make()
  for (let i = 0; i < 7; i++) s.set({ time: '13:00', text: `n${i}`, by: 'a' })
  h.at(at(27, 13, 0))
  await s.tick()
  assert.equal(h.sent.length, 5)
  h.at(at(27, 13, 0) + 20_000)
  await s.tick()
  assert.equal(h.sent.length, 7)
  assert.ok(s.list().every((a) => a.state === 'sent'))
})

test('text that grows when secrets are hidden is refused, not cut', () => {
  const s = setup().make()
  const r = s.set({ time: '17:00', text: 'key=x '.repeat(49).trim(), by: 'a' })
  assert.ok(!r.ok && /most is 300/.test(r.reason), JSON.stringify(r))
})

test('stop then start while a tick is running leaves one timer', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => { release = r })
  const h = setup({ deliver: async () => { await gate; return { ok: true } } })
  const s = h.make()
  s.set({ time: '13:00', text: 'x', by: 'a' })
  h.at(at(27, 13, 0))
  s.start()
  s.stop()
  s.start()
  release()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.timers.size, 1)
  s.stop()
})

test('alertLine and describeAlerts', () => {
  const base: Alert = { id: 'a3', text: 'hi', time: '17:20', date: '2026-11-27', repeat: 'once', by: 'x', createdAt: 0, nextAt: 1, state: 'pending' }
  assert.equal(alertLine(base, false), 'Alert: hi')
  assert.equal(alertLine(base, true), 'Alert (late, due 17:20): hi')
  assert.equal(describeAlerts([], 0), 'No alerts.')
  const out = describeAlerts([
    base,
    { ...base, id: 'a4', time: '08:00', date: undefined, repeat: 'weekdays', nextAt: new Date(2026, 10, 30, 8, 0).getTime(), lastResult: 'sent' },
    { ...base, id: 'a2', time: '09:00', date: '2026-11-26', state: 'sent', nextAt: null, lastResult: 'sent late' }
  ], 0).split('\n')
  assert.equal(out[0], 'a3 · 17:20 Fri 27 Nov · once · pending · "hi"')
  assert.ok(out[1].startsWith('a4 · 08:00 weekdays, next Mon 30 Nov · pending · last: sent'))
  assert.equal(out[2], 'a2 · 09:00 Thu 26 Nov · once · sent late')
})
