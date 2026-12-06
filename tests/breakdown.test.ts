import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FIVE_H, WEEK, bySource, biggestTurns, formatReport, labelOf, report, shareOf, taskLines, type Context, type TaskEvent } from '../src/main/breakdown.ts'
import type { PromptRow, Row } from '../src/main/ledger.ts'

const NOW = new Date('2026-11-24T15:00:00').getTime()
const H = 3_600_000
let n = 0
const row = (o: Partial<Row>): Row => ({ t: NOW - H, src: 'director', k: 'director', sid: "s", m: "claude-sonnet-5-5", i: 0, cw: 0, cr: 0, o: 0, tc: 0, id: `r${n++}`, ...o })

test('roll-up by source counts fresh input, newly cached and output; cache reads apart; sub-agents split out', () => {
  const rows = [
    row({ src: 'lead:shop', k: 'lead', i: 10, cw: 100, o: 50, cr: 1000 }),
    row({ src: 'lead:shop', k: 'sub', ag: 'a', i: 0, cw: 0, o: 40, m: 'claude-haiku-5-5' }),
    row({ src: 'director', i: 5, o: 5 })
  ]
  const s = bySource(rows, [])
  assert.deepEqual(s.map((x) => [x.src, x.tokens, x.sub, x.cacheRead, x.calls]), [['lead:shop', 200, 40, 1000, 2], ['director', 10, 0, 0, 1]])
  assert.deepEqual(s[0].models, { 'claude-sonnet-5-5': 160, 'claude-haiku-5-5': 40 })
})

test('brief rows read as the kind of run noted for them', () => {
  const r = row({ src: 'brief', k: 'brief', t: NOW - 1000 })
  assert.equal(labelOf(r, [{ kind: 'weekly', start: NOW - 5000, end: NOW }]), 'brief:weekly')
  assert.equal(labelOf(r, []), 'brief')
  assert.equal(labelOf(row({ t: NOW - 10 * H, src: 'brief' }), [{ kind: 'daily', start: NOW - 5000, end: NOW }]), 'brief')
})

test('biggest turns: tokens, last model, context at the last call, tool calls and prompt length', () => {
  const rows = [
    row({ tn: 'A', t: NOW - 5000, i: 2, cw: 100, cr: 900, o: 10, tc: 1, m: 'claude-fable-5' }),
    row({ tn: 'A', t: NOW - 4000, i: 3, cw: 0, cr: 1100, o: 20, tc: 2, m: 'claude-sonnet-5-5' }),
    row({ tn: 'B', t: NOW - 3000, i: 1, o: 1 }),
    row({ tn: 'C', src: 'lead:x', k: 'lead', i: 9999 })
  ]
  const prompts: PromptRow[] = [{ p: 1, t: NOW - 6000, src: 'director', tn: 'A', ch: 321, ev: true }]
  const t = biggestTurns(rows, prompts)
  assert.equal(t.length, 2)
  assert.deepEqual([t[0].tokens, t[0].model, t[0].context, t[0].toolCalls, t[0].promptChars, t[0].event, t[0].at], [135, 'claude-sonnet-5-5', 1103, 3, 321, true, NOW - 6000])
  assert.equal(t[1].promptChars, null)
})

const ev = (o: TaskEvent): TaskEvent => o
test('task lines split lead from sub-agents, carry goal length, model, effort and the estimate, and respect the task window', () => {
  const events: TaskEvent[] = [
    ev({ kind: 'task-start', at: new Date(NOW - 4 * H).toISOString(), taskId: 't1', lead: 'lead-shop', goal: 'x'.repeat(40), estimate: { tokens: 50_000 }, model: 'sonnet', effort: 'high' }),
    ev({ kind: 'task-end', at: new Date(NOW - 2 * H).toISOString(), taskId: 't1', outcome: 'done' }),
    ev({ kind: 'task-start', at: new Date(NOW - 2 * H).toISOString(), taskId: 't2', lead: 'lead-shop', goal: 'next', estimate: { tokens: 1000 } })
  ]
  const rows = [
    row({ src: 'lead:shop', k: 'lead', t: NOW - 3 * H, o: 1000 }),
    row({ src: 'lead:shop', k: 'sub', t: NOW - 3 * H, o: 500 }),
    row({ src: 'lead:shop', k: 'lead', t: NOW - H, o: 70 }),
    row({ src: 'lead:other', k: 'lead', t: NOW - 3 * H, o: 9 })
  ]
  const t = taskLines(events, rows, NOW - 24 * H, NOW, NOW)
  assert.equal(t.length, 2)
  const t1 = t.find((x) => x.taskId === 't1')!
  assert.deepEqual([t1.own, t1.sub, t1.estimate, t1.goalChars, t1.model, t1.effort, t1.outcome], [1000, 500, 50_000, 40, 'sonnet', 'high', 'done'])
  const t2 = t.find((x) => x.taskId === 't2')!
  assert.deepEqual([t2.own, t2.outcome], [70, 'running'])
  // A window that holds none of a task's rows leaves it out.
  assert.equal(taskLines(events, rows, NOW - 90 * 60_000, NOW, NOW).length, 1)
})

test('share maths: tokens over the learned rate, the remainder is not visible to Jarvis', () => {
  const rows = [row({ src: 'director', o: 5000, t: NOW - H }), row({ src: 'lead:shop', k: 'lead', o: 15_000, t: NOW - H })]
  const lim = { usedPct: 30, resetsAt: NOW + 2 * H }
  const s = shareOf('5-hour', lim, FIVE_H, 1000, 'RATE', 'why', rows, [], NOW)
  assert.deepEqual(s.lines.map((l) => [l.src, l.pct]), [['lead:shop', 15], ['director', 5]])
  assert.equal(s.notVisiblePct, 10)
  assert.equal(s.na, undefined)
})

test('share is n/a with the reason when it cannot be read, learned or does not add up', () => {
  const rows = [row({ o: 5000 })]
  assert.match(shareOf('5-hour', null, FIVE_H, 1000, 'RATE', 'w', rows, [], NOW).na!, /^n\/a \(LIMIT-NO-READING\)/)
  assert.match(shareOf('5-hour', { usedPct: 5, resetsAt: null }, FIVE_H, 1000, 'RATE', 'w', rows, [], NOW).na!, /^n\/a \(LIMIT-NO-RESET-TIME\)/)
  const noRate = shareOf('weekly', { usedPct: 5, resetsAt: NOW + H }, WEEK, null, 'WEEK-RATE-NOT-LEARNED', 'not learned', rows, [], NOW)
  assert.match(noRate.na!, /^n\/a \(WEEK-RATE-NOT-LEARNED\)/)
  assert.equal(noRate.lines[0].pct, null)
  assert.equal(noRate.notVisiblePct, null)
  const over = shareOf('5-hour', { usedPct: 2, resetsAt: NOW + H }, FIVE_H, 1000, 'RATE', 'w', rows, [], NOW)
  assert.match(over.na!, /^n\/a \(SHARES-EXCEED-READING\)/)
  assert.equal(over.notVisiblePct, null)
})

test('windows: today starts at midnight, the 5-hour window at its reset minus five hours; tokens outside are left out', () => {
  const rows = [
    row({ t: NOW - 20 * H, o: 1 }), // yesterday
    row({ t: NOW - 6 * H, o: 10 }), // today, before the window
    row({ t: NOW - 3 * H, o: 100 }) // in both
  ]
  const ctx: Context = { now: NOW, limits: { fiveHour: { usedPct: 10, resetsAt: NOW + 2 * H }, sevenDay: null }, perPctFive: 100, perPctWeek: null, tasks: [] }
  const r = report(rows, [], [], ctx)
  assert.equal(r.today.total, 110)
  assert.equal(r.five.total, 100)
  assert.equal(r.five.note, undefined)
  assert.equal(r.five.from, NOW + 2 * H - FIVE_H)
  assert.equal(r.share.five.notVisiblePct, 9)
  assert.match(r.share.week.na!, /LIMIT-NO-READING/)
  // No reset time: the last five hours, said so.
  const r2 = report(rows, [], [], { ...ctx, limits: { fiveHour: { usedPct: 10, resetsAt: null }, sevenDay: null } })
  assert.match(r2.five.note!, /n\/a \(LIMIT-NO-RESET-TIME\)/)
  assert.equal(r2.five.total, 100)
})

test('the text breakdown is short and says rough, n/a and not visible', () => {
  const rows = [row({ src: 'director', o: 5000, t: NOW - H, tn: 'A' }), row({ src: 'lead:shop', k: 'lead', o: 15_000, t: NOW - H })]
  const ctx: Context = { now: NOW, limits: { fiveHour: { usedPct: 30, resetsAt: NOW + 2 * H }, sevenDay: null }, perPctFive: 1000, perPctWeek: null, tasks: [] }
  const text = formatReport(report(rows, [], [], ctx), 'window')
  assert.match(text, /By source:/)
  assert.match(text, /lead:shop: 15k/)
  assert.match(text, /not visible to Jarvis 10\.0%/)
  assert.match(text, /Share of weekly figure: n\/a \(LIMIT-NO-READING\)/)
  assert.match(text, /rough/)
  assert.ok(text.split('\n').length < 20)
})
