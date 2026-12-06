import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { billable, taskSpans, type TaskEvent } from '../src/main/breakdown.ts'
import { quoteless } from '../src/main/debrief.ts'
import type { Line } from '../src/main/leadinfo.ts'
import type { Row } from '../src/main/ledger.ts'
import { detectSession, gatherDigests, parseRefusals, type DetectInput } from '../src/main/reviewDetect.ts'
import type { DigestEvent, FindingKind } from '../src/main/reviewTypes.ts'

const dir = new URL('./fixtures/deep-review/', import.meta.url)
const text = (f: string): string => readFileSync(new URL(f, dir), 'utf8')
const entries = text('lead-transcript.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line)
const rows = JSON.parse(text('ledger-rows.json')) as Row[]
const refusalText = text('refusals.jsonl')
const T0 = Date.parse('2026-12-04T10:00:00Z')
const MIN = 60_000
const SRC = 'lead:demo-project'
const sum = (ids: string[]): number => rows.filter((r) => ids.includes(r.id)).reduce((s, r) => s + billable(r), 0)
const mids = (ns: number[]): string[] => ns.map((n) => `emo_session_${String(n).padStart(2, '0')}`)

const input = (o: Partial<DetectInput> = {}): DetectInput => ({
  key: 'S1', src: SRC, sids: ['demo0001'], entries, rows, refusals: parseRefusals(refusalText, null).filter((r) => r.lead === 'lead-demo-project'),
  t0: T0 - 60 * MIN, t1: T0 + 4 * 60 * MIN, problem: null, ...o
})
const of = (events: DigestEvent[], kind: FindingKind): DigestEvent[] => events.filter((e) => e.kind === kind)

test('parseRefusals keeps valid lines in time order, strips quote marks, and is empty with no log', () => {
  assert.deepEqual(parseRefusals(null, null), [])
  const all = parseRefusals(refusalText, null)
  assert.equal(all.length, 4)
  assert.deepEqual(all.map((r) => r.at), [...all.map((r) => r.at)].sort((a, b) => a - b))
  const echo = all.find((r) => r.key === 'k-echo')!
  assert.equal(echo.what, "echo 'hi' > C:/work/demo-project/out.txt")
  assert.equal(echo.lead, 'lead-demo-project')
  // The rotated file comes first in time.
  const both = parseRefusals('{"at":5,"lead":"a","tool":"Bash","key":"k2","what":"two"}\n', '{"at":1,"lead":"a","tool":"Bash","key":"k1","what":"one"}\n')
  assert.deepEqual(both.map((r) => r.key), ['k1', 'k2'])
})

test('every detector fires on the fixture with its time, quote and ledger tokens', () => {
  const d = detectSession(input())
  assert.equal(d.key, 'S1')
  assert.equal(d.src, SRC)
  assert.equal(d.problem, null)
  assert.equal(d.tokens, rows.reduce((s, r) => s + billable(r), 0))
  const ids = d.events.map((e) => e.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.every((id) => /^S1-E\d+$/.test(id)))
  assert.deepEqual(d.events.map((e) => e.t), [...d.events.map((e) => e.t)].sort((a, b) => a - b))
  for (const e of d.events) {
    assert.ok(e.quote.length > 0 && e.quote.length <= 200, `${e.id} quote length`)
    assert.ok(!/["`]/.test(e.quote), `${e.id} quote marks`)
  }

  const [compaction] = of(d.events, 'compaction')
  assert.equal(of(d.events, 'compaction').length, 1)
  assert.equal(compaction.t, T0 + 14 * MIN)
  assert.equal(compaction.quote, 'Conversation compacted')
  assert.equal(compaction.tokens, sum(mids([13])))

  assert.equal(of(d.events, 'tool-error').length, 3)
  const err = of(d.events, 'tool-error')[0]
  assert.equal(err.t, T0 + 4 * MIN + 10_000)
  assert.equal(err.quote, "Error: Cannot find module 'export-csv' in C:/work/demo-project")
  assert.equal(err.tokens, sum(mids([6])))

  const [loop] = of(d.events, 'error-loop')
  assert.equal(of(d.events, 'error-loop').length, 1)
  assert.equal(loop.t, T0 + 4 * MIN + 10_000)
  assert.match(loop.detail, /Bash.*3 times/)
  assert.equal(loop.tokens, sum(mids([6, 7, 8])))
  assert.equal(loop.minutes, 1)

  const refusals = of(d.events, 'refusal')
  assert.equal(refusals.length, 3)
  assert.equal(refusals[0].t, T0 + 210_000)
  assert.equal(refusals[0].quote, 'git push origin main')
  assert.ok(refusals.every((e) => e.tokens === undefined))
  const [again] = of(d.events, 'repeat-approval')
  assert.equal(of(d.events, 'repeat-approval').length, 1)
  assert.equal(again.t, T0 + 630_000)
  assert.equal(again.quote, 'git push origin main')
  assert.match(again.detail, /2 times/)
  assert.equal(again.tokens, undefined)

  const [fan] = of(d.events, 'fan-out')
  assert.equal(of(d.events, 'fan-out').length, 1)
  assert.equal(fan.t, T0 + 6 * MIN)
  assert.match(fan.detail, /4 /)
  assert.equal(fan.quote, 'Find the CSV helpers')
  assert.equal(fan.tokens, 4 * (3 + 5000 + 800))

  const [rev] = of(d.events, 'repeat-review')
  assert.equal(of(d.events, 'repeat-review').length, 1)
  assert.equal(rev.t, T0 + 12 * MIN)
  assert.equal(rev.quote, 'Review the export change again')
  assert.match(rev.detail, /2 times/)
  assert.equal(rev.tokens, 3 + 9500 + 1600)

  // Four reads in the file (one spelled with backslashes) and one resumed copy that must not count.
  const [reread] = of(d.events, 'reread')
  assert.equal(of(d.events, 'reread').length, 1)
  assert.equal(reread.t, T0 + 2 * MIN)
  assert.equal(reread.quote, 'C:/work/demo-project/src/report.ts')
  assert.match(reread.detail, /4 times/)
  assert.equal(reread.tokens, sum(mids([3, 4, 5])))

  // The next call after the hook has no ledger row, so it has no tokens.
  const [hook] = of(d.events, 'stop-hook')
  assert.equal(of(d.events, 'stop-hook').length, 1)
  assert.equal(hook.t, T0 + 13 * MIN)
  assert.equal(hook.quote, 'Stop hook feedback: run the tests before you stop.')
  assert.equal('tokens' in hook, false)

  const [wait] = of(d.events, 'user-wait')
  assert.equal(of(d.events, 'user-wait').length, 1)
  assert.equal(wait.t, T0 + 15 * MIN)
  assert.equal(wait.minutes, 30)
  assert.equal(wait.quote, quoteless('Done with the export. Do you want the button on the print view too?', 200))
  assert.equal('tokens' in wait, false)

  const [idle] = of(d.events, 'idle')
  assert.equal(of(d.events, 'idle').length, 1)
  assert.equal(idle.t, T0 + 46 * MIN)
  assert.equal(idle.minutes, 34)
  assert.equal(idle.quote, 'Build started.')

  const [rebuild] = of(d.events, 'cache-rebuild')
  assert.equal(of(d.events, 'cache-rebuild').length, 1)
  assert.equal(rebuild.t, T0 + 45 * MIN)
  assert.equal(rebuild.minutes, 30)
  assert.equal(rebuild.tokens, sum(mids([15])))
  assert.match(rebuild.detail, /52k/)

  const [bloat] = of(d.events, 'context-bloat')
  assert.equal(of(d.events, 'context-bloat').length, 1)
  assert.equal(bloat.t, T0 + 4 * MIN)
  assert.match(bloat.detail, /6 calls/)
  assert.equal(bloat.tokens, sum(mids([6, 7, 8, 9, 10, 11])))
})

test('an event whose calls have no ledger row has no tokens, and nothing is estimated', () => {
  const d = detectSession(input({ rows: [] }))
  assert.equal(d.tokens, 0)
  assert.ok(d.events.length > 10)
  for (const e of d.events) assert.equal('tokens' in e, false, `${e.id} ${e.kind}`)
  // Times still come from timestamps.
  assert.equal(of(d.events, 'idle')[0].minutes, 34)
})

test('lines outside the span are ignored, and an unreadable transcript still gives the log events', () => {
  const d = detectSession(input({ entries: [], problem: 'n/a (TRANSCRIPT-NOT-FOUND): 1 of 1 sessions of this task have no transcript.' }))
  assert.match(d.problem!, /TRANSCRIPT-NOT-FOUND/)
  assert.deepEqual([...new Set(d.events.map((e) => e.kind))].sort(), ['refusal', 'repeat-approval'])
  const early = detectSession(input({ t0: T0 + 5 * MIN, t1: T0 + 10 * MIN, refusals: [] }))
  assert.equal(of(early.events, 'compaction').length, 0)
  assert.equal(of(early.events, 'reread').length, 0)
  assert.equal(of(early.events, 'fan-out').length, 1)
})

test('eight sub-agent starts in a session, one per turn, count as a fan-out', () => {
  const lines: Line[] = Array.from({ length: 9 }, (_, n) => ({
    type: 'assistant', uuid: `f${n}`, timestamp: new Date(T0 + n * MIN).toISOString(),
    message: { id: `msg_f${n}`, usage: { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 10, output_tokens: 1 }, content: [{ type: 'tool_use', id: `t${n}`, name: 'Task', input: { description: `job ${n}` } }] }
  }))
  const fan = of(detectSession(input({ entries: lines, rows: [], refusals: [] })).events, 'fan-out')
  assert.equal(fan.length, 1)
  assert.match(fan[0].detail, /9 /)
  assert.equal(fan[0].quote, 'job 7')
})

test('gatherDigests ranks sessions by billable tokens, adds restart and over-estimate events', () => {
  const extra: Row = { t: T0 + 90 * MIN, src: SRC, k: 'lead', sid: 'demo0002', m: 'claude-sonnet-5-5', i: 5, cw: 700, cr: 0, o: 50, tc: 0, id: 'emo_session_90' }
  const all: Row[] = [
    ...rows, extra,
    { t: T0 + MIN, src: 'director', k: 'director', sid: 'dir00001', m: 'claude-opus-4-7', i: 1, cw: 1000, cr: 0, o: 10, tc: 0, id: 'dir_row_1' },
    { t: T0 + MIN, src: 'brief', k: 'brief', sid: 'brf00001', m: 'claude-haiku-4-5', i: 1, cw: 9_000_000, cr: 0, o: 10, tc: 0, id: 'brf_row_1' },
    { t: T0 - 5 * 60 * MIN, src: 'director', k: 'director', sid: 'dir00001', m: 'claude-opus-4-7', i: 1, cw: 9_000_000, cr: 0, o: 10, tc: 0, id: 'dir_old_1' }
  ]
  const tasks: TaskEvent[] = [{ kind: 'task-start', at: new Date(T0).toISOString(), taskId: 'lead-demo-project-1', lead: 'lead-demo-project', goal: 'Add the export button', estimate: { tokens: 10_000 } }]
  const asked: string[][] = []
  const digests = gatherDigests({
    rows: all, spans: taskSpans(tasks, T0 + 5 * 60 * MIN),
    refusals: { current: refusalText, old: null },
    readTranscripts: (sids) => { asked.push(sids); return { problem: null, descriptions: new Map(), entries: sids.includes('demo0001') ? entries : [] } },
    t0: T0 - 60 * MIN, t1: T0 + 4 * 60 * MIN
  })
  assert.deepEqual(digests.map((d) => [d.key, d.src]), [['S1', SRC], ['S2', 'director']])
  assert.deepEqual(asked.map((s) => s.join(',')), ['demo0001,demo0002', 'dir00001'])
  const lead = digests[0]
  const used = all.filter((r) => r.src === SRC).reduce((s, r) => s + billable(r), 0)
  assert.equal(lead.tokens, used)
  assert.equal(digests[1].tokens, 1011)
  assert.ok(lead.events.every((e) => e.id.startsWith('S1-E')))
  assert.equal(new Set(lead.events.map((e) => e.id)).size, lead.events.length)
  assert.deepEqual(lead.events.map((e) => e.t), [...lead.events.map((e) => e.t)].sort((a, b) => a - b))
  const [restart] = of(lead.events, 'restart')
  assert.equal(restart.t, extra.t)
  assert.equal(restart.quote, 'demo0002')
  assert.equal(restart.tokens, billable(extra))
  const [over] = of(lead.events, 'over-estimate')
  assert.equal(over.quote, 'Add the export button')
  assert.equal(over.tokens, used - 10_000)
  assert.equal(of(lead.events, 'repeat-approval').length, 1)
  // The director has neither refusals nor transcript lines.
  assert.equal(digests[1].events.length, 0)
})

test('a task within twice its estimate is not an over-estimate', () => {
  const tasks: TaskEvent[] = [{ kind: 'task-start', at: new Date(T0).toISOString(), taskId: 'lead-demo-project-1', lead: 'lead-demo-project', estimate: { tokens: 400_000 } }]
  const [d] = gatherDigests({
    rows, spans: taskSpans(tasks, T0 + 5 * 60 * MIN), refusals: { current: null, old: null },
    readTranscripts: () => ({ problem: 'n/a (TRANSCRIPT-NOT-FOUND): none', descriptions: new Map(), entries: [] }),
    t0: T0 - 60 * MIN, t1: T0 + 4 * 60 * MIN
  })
  assert.equal(of(d.events, 'over-estimate').length, 0)
  assert.match(d.problem!, /TRANSCRIPT-NOT-FOUND/)
})
