import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALERT_MS, whyUnsent } from '../src/main/goalAlert.ts'
import { goalLog } from '../src/main/leadEvents.ts'

const QUEUED = Date.parse('2026-01-01T12:00:00Z')
const at = (s: number): string => new Date(QUEUED + s * 1000).toISOString()
const rec = (s: number, r: object): string => JSON.stringify({ timestamp: at(s), ...r })
const prompt = (s: number): string => rec(s, { type: 'user', message: { content: 'Do it.' } })
const reply = (s: number, stop = 'end_turn'): string => rec(s, { type: 'assistant', message: { stop_reason: stop, content: [{ type: 'text', text: 'ok' }] } })
const system = (s: number, subtype: string, extra: object = {}): string => rec(s, { type: 'system', subtype, ...extra })
const hooks = (s: number, ...infos: [string, number][]): string => system(s, 'stop_hook_summary', { hookInfos: infos.map(([command, durationMs]) => ({ command, durationMs })) })
const boundary = (s: number, trigger: string): string => system(s, 'compact_boundary', { compactMetadata: { trigger } })

const HELD = 'its turn has ended but is not closed yet; no slow Stop hook can be named'
const WORKING = 'it is still working on its previous turn'

test('the threshold is 3 minutes', () => assert.equal(ALERT_MS, 3 * 60_000))

test('a manual compaction since the retask means the goal was not typed', () => {
  const lines = [boundary(10, 'manual')]
  assert.equal(whyUnsent(lines, QUEUED, 'retask'), 'it has compacted, but the goal has not been typed')
  assert.equal(whyUnsent([boundary(-10, 'manual')], QUEUED, 'retask'), 'compaction has not finished')
  assert.equal(whyUnsent([boundary(10, 'auto')], QUEUED, 'retask'), 'compaction has not finished')
})

test('a turn held open names the slowest recent Stop hook, cleaned and cut', () => {
  const lines = [prompt(-100), reply(-90), hooks(-40, ['quick', 100], ['npm\n"test"', 95_400], ['slow-ish', 31_000]), system(-39, 'turn_duration'), prompt(-30), reply(-20)]
  assert.equal(whyUnsent(lines, QUEUED, 'retask'), `its turn is still held open, probably by a Stop hook still running: "npm 'test'" (the slowest recent one, 95 s)`)
  const long = whyUnsent([hooks(-40, ['x'.repeat(500), 30_000]), prompt(-30), reply(-20)], QUEUED, 'retask')
  assert.ok(long.length < 250, long)
})

test('a turn held open with no slow hook to name', () => {
  assert.equal(whyUnsent([hooks(-40, ['quick', 29_999]), system(-39, 'turn_duration'), prompt(-30), reply(-20)], QUEUED, 'retask'), HELD)
})

test('a turn still running', () => {
  assert.equal(whyUnsent([prompt(-30)], QUEUED, 'retask'), WORKING)
  assert.equal(whyUnsent([prompt(-30), reply(-20, 'tool_use')], QUEUED, 'retask'), WORKING)
  assert.equal(whyUnsent([reply(-40), system(-39, 'turn_duration'), prompt(-30)], QUEUED, 'start'), WORKING)
  assert.equal(whyUnsent([reply(-40), prompt(-30)], QUEUED, 'retask'), WORKING)
})

test('a finished turn leaves compaction for a retask and nothing readable for a start', () => {
  const lines = [prompt(-30), reply(-20), hooks(-19, ['slow', 60_000]), system(-18, 'turn_duration')]
  assert.equal(whyUnsent(lines, QUEUED, 'retask'), 'compaction has not finished')
  assert.equal(whyUnsent(lines, QUEUED, 'start'), 'n/a (NOT-READ): the transcript does not say why')
})

test('sidechain and unparsable lines are ignored, and no transcript is n/a', () => {
  const side = rec(-5, { type: 'assistant', isSidechain: true, message: { stop_reason: 'tool_use', content: [] } })
  assert.equal(whyUnsent(['{half', prompt(-30), reply(-20), side], QUEUED, 'retask'), HELD)
  for (const lines of [[], ['', '{half']]) assert.equal(whyUnsent(lines, QUEUED, 'start'), 'n/a (NO-TRANSCRIPT): the reason cannot be read')
})

test('a goal log says how long its goal has waited, until sent or given up', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-goalalert-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const make = () => goalLog(join(dir, 'events.jsonl'), { lead: 'lead-demo', project: 'Demo', taskId: 't1' }, 'retask')
  const sent = make()
  assert.ok(sent.waitingMs(Date.now() + 5000)! >= 5000)
  assert.equal(sent.told, false)
  let settled = 0
  sent.onSettled = () => void settled++
  sent.sent()
  sent.drop('later')
  assert.equal(sent.waitingMs(Date.now()), null)
  assert.equal(settled, 1)
  const gone = make()
  gone.gaveUp('why')
  assert.equal(gone.waitingMs(Date.now()), null)
})
