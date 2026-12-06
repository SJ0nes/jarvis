import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { biggestTurns, formatReport, report, taskLines, taskSpans, type TaskEvent } from '../src/main/breakdown.ts'
import { countRefusals, findTask, formatDebrief, readTranscripts, scanEntries, taskDebrief, type DebriefInput } from '../src/main/debrief.ts'
import type { PromptRow, Row } from '../src/main/ledger.ts'

const NOW = new Date('2026-11-24T15:00:00').getTime()
const MIN = 60_000
const T0 = NOW - 60 * MIN
const iso = (t: number): string => new Date(t).toISOString()
let n = 0
const row = (o: Partial<Row>): Row => ({ t: T0 + MIN, src: 'lead:shop', k: 'lead', sid: 'abcd1234', m: 'claude-sonnet-5-5', i: 0, cw: 0, cr: 0, o: 0, tc: 0, id: `r${n++}`, ...o })
const events: TaskEvent[] = [
  { kind: 'task-start', at: iso(T0 - 120 * MIN), taskId: 'lead-shop-1', lead: 'lead-shop', goal: 'old' },
  { kind: 'task-end', at: iso(T0 - 100 * MIN), taskId: 'lead-shop-1', outcome: 'done' },
  { kind: 'task-start', at: iso(T0), taskId: 'lead-shop-2', lead: 'lead-shop', goal: 'x'.repeat(900), estimate: { tokens: 500_000, minutes: 30 } as { tokens: number }, model: 'sonnet', effort: 'medium' }
]
const span = findTask(taskSpans(events, NOW), 'shop')!
const input = (o: Partial<DebriefInput> = {}): DebriefInput => ({ span, rows: [row({ o: 10 })], prompts: [], transcripts: { problem: null, descriptions: new Map(), entries: [] }, refusals: 0, now: NOW, ...o })

test('a lead name means its latest task; a taskId means that task; unknown is n/a', () => {
  const spans = taskSpans(events, NOW)
  for (const want of ['shop', 'lead-shop', 'lead:shop']) assert.equal(findTask(spans, want)!.start.taskId, 'lead-shop-2')
  assert.equal(findTask(spans, 'lead-shop-1')!.start.taskId, 'lead-shop-1')
  assert.match(taskDebrief('nope', { events, rows: [], prompts: [], refusalsFile: 'x.jsonl', now: NOW }), /^n\/a \(UNKNOWN-TASK\)/)
})

test('a full-size task: parts add up to taskLines, largest first, outside rows excluded, under 1,500 characters', () => {
  const rows: Row[] = []
  const descriptions = new Map<string, string>()
  for (let a = 1; a <= 9; a++) {
    rows.push(row({ k: 'sub', ag: `agent-${a}`, o: a * 10_000, tc: a }))
    descriptions.set(`agent-${a}`, `job ${a} \u202e ${'long '.repeat(40)}`)
  }
  for (let t = 1; t <= 5; t++) rows.push(row({ tn: `t${t}`, o: t * 100_000, tc: 2 }))
  rows.push(row({ o: 7000 }), row({ t: T0 - MIN, o: 999_999 }), row({ src: 'lead:other', o: 888_888 }))
  const prompts: PromptRow[] = [{ p: 1, t: T0 + MIN, src: 'lead:shop', tn: 't5', ch: 4, ev: true }]
  const line = taskLines(events, rows, 0, NOW, NOW).find((x) => x.taskId === 'lead-shop-2')!
  assert.deepEqual([line.own, line.sub], [1_507_000, 450_000])
  const text = formatDebrief(input({ rows, prompts, transcripts: { problem: null, descriptions, entries: [] } }))
  assert.match(text, /Actual: 2\.0M tokens \(lead 1\.5M, sub-agents 450k\)/)
  // 90+80+70+60+50+40 shown and 3 smaller (60k) make the sub-agent total; 500+400+300, 2 others (300k) and 7k make own.
  assert.deepEqual([...text.matchAll(/^- (\d+)k sonnet/gm)].map((m) => Number(m[1])), [90, 80, 70, 60, 50, 40])
  assert.match(text, /- 3 smaller: 60k tokens/)
  assert.match(text, /: 500k, 1 calls, 2 tool calls \(event\)/)
  assert.match(text, /- 2 other turns: 300k/)
  assert.match(text, /- outside any turn: 7k, 1 calls/)
  assert.ok(!text.includes('\u202e'))
  assert.ok(text.length < 1500, String(text.length))
})

test('each unreadable value reads n/a with a reason', () => {
  const noMeta = formatDebrief(input({ rows: [row({ k: 'sub', ag: 'agent-z', o: 5 })] }))
  assert.match(noMeta, /description n\/a \(NO-META\)/)
  assert.match(noMeta, /n\/a \(NO-EDITS\)/)
  assert.match(noMeta, /time n\/a \(NO-TASK-END\)/)
  const lost = formatDebrief(input({ transcripts: readTranscripts(['abcd1234'], join(tmpdir(), 'no-such-claude')) }))
  assert.match(lost, /Stop-hook blocks: n\/a \(TRANSCRIPT-NOT-FOUND\)/)
  assert.match(lost, /Actual: 10 tokens/)
  assert.match(formatDebrief(input({ rows: [] })), /Actual: n\/a \(NO-LEDGER-ROWS\)/)
  const bare = findTask(taskSpans(events, NOW), 'lead-shop-1')!
  assert.match(formatDebrief(input({ span: bare })), /Estimate: n\/a \(NO-ESTIMATE\)/)
})

test('refusals are counted only, and n/a when the log is missing or may have been dropped', () => {
  const line = (at: number, lead = 'lead-shop'): string => JSON.stringify({ at, lead, what: 'SECRET', reason: 'SECRET' })
  const log = [line(T0 + 1), line(T0 + 2), line(T0 - 1), line(T0 + 3, 'lead-other'), 'junk', 'null'].join('\n')
  assert.equal(countRefusals(log, null, 'lead-shop', T0, NOW), 2)
  assert.equal(countRefusals(log, line(T0 - 5), 'lead-shop', T0, NOW), 2)
  assert.match(String(countRefusals(log, line(T0 + 5), 'lead-shop', T0, NOW)), /REFUSALS-ROTATED/)
  assert.match(String(countRefusals(null, null, 'lead-shop', T0, NOW)), /REFUSALS-NO-LOG/)
  const dir = mkdtempSync(join(tmpdir(), 'debrief-'))
  writeFileSync(join(dir, 'refusals.jsonl'), log)
  const text = taskDebrief('shop', { events, rows: [], prompts: [], refusalsFile: join(dir, 'refusals.jsonl'), claudeDir: dir, now: NOW })
  assert.match(text, /Approval refusals logged \(hard blocks aren't logged\): 2/)
  assert.ok(!text.includes('SECRET'))
})

test('a finished session is found by its short id, with sub-agents, stop-hook blocks and work after the last edit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'debrief-'))
  const subDir = join(dir, 'projects', 'p', 'abcd1234-full', 'subagents')
  mkdirSync(subDir, { recursive: true })
  const edit = (t: number, id: string, file: string): object => ({ type: 'assistant', timestamp: iso(t), message: { id, content: [{ type: 'tool_use', name: 'Edit', input: { file_path: file } }] } })
  const stop = { type: 'user', isMeta: true, timestamp: iso(T0 + MIN), message: { content: 'Stop hook feedback:\nno' } }
  const jsonl = (list: object[]): string => list.map((x) => JSON.stringify(x)).join('\n')
  writeFileSync(join(dir, 'projects', 'p', 'abcd1234-full.jsonl'), jsonl([stop, edit(T0 + 2 * MIN, 'msg_edit', 'C:\\x\\a.ts'), edit(T0 + 9 * MIN, 'm2', 'C:\\x\\docs\\progress.md')]))
  writeFileSync(join(subDir, 'agent-q.jsonl'), jsonl([stop]))
  writeFileSync(join(subDir, 'agent-q.meta.json'), JSON.stringify({ description: 'check it' }))
  const tr = readTranscripts(['abcd1234'], dir)
  assert.equal(tr.problem, null)
  assert.equal(tr.descriptions.get('agent-q'), 'check it')
  assert.deepEqual(scanEntries(tr.entries, T0, NOW), { stopBlocks: 2, lastEdit: { t: T0 + 2 * MIN, id: 'msg_edit' }, progressWrites: 1 })
  const rows = [row({ t: T0 + 2 * MIN, id: 'msg_edit', tn: 'a', o: 1 }), row({ t: T0 + 3 * MIN, tn: 'a', o: 20 }), row({ t: T0 + 4 * MIN, k: 'sub', ag: 'agent-q', o: 300 })]
  const text = formatDebrief(input({ rows, transcripts: tr }))
  assert.match(text, /1 lead model calls in 1 turns; 320 task tokens\. Writes to docs\/progress\.md/)
  assert.match(text, /"check it"/)
  assert.match(readTranscripts(['abcd1234', 'ffff0000'], dir).problem!, /TRANSCRIPT-NOT-FOUND\): 1 of 2/)
})

test('the breakdown names each task by id, and sub-agent rows are never a turn', () => {
  const rows = [row({ tn: 'a', o: 10 }), row({ tn: 'a', k: 'sub', o: 99 })]
  assert.deepEqual(biggestTurns(rows, [], 'lead:shop').map((t) => t.tokens), [10])
  const r = report(rows, [], [], { now: NOW, limits: null, perPctFive: null, perPctWeek: null, tasks: events })
  assert.match(formatReport(r, 'today'), /- lead-shop-2: lead:shop/)
})

test('a refusal log that exists but cannot be read is n/a, not a count from the older one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'debrief-'))
  // A folder where the file should be: it exists and reading it fails.
  mkdirSync(join(dir, 'refusals.jsonl'))
  writeFileSync(join(dir, 'refusals.old.jsonl'), JSON.stringify({ at: T0 - 5, lead: 'lead-shop' }))
  const text = taskDebrief('shop', { events, rows: [], prompts: [], refusalsFile: join(dir, 'refusals.jsonl'), claudeDir: dir, now: NOW })
  assert.match(text, /REFUSALS-UNREADABLE/)
})

test('a failed or refused edit is not the last file change', () => {
  const call = (t: number, id: string, file: string) => ({ type: 'assistant', timestamp: iso(t), message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Write', input: { file_path: file } }] } })
  const result = (t: number, id: string, bad: boolean) => ({ type: 'user', timestamp: iso(t), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: bad }] } })
  const entries = [call(T0 + MIN, 'a', 'a.ts'), result(T0 + MIN, 'a', false), call(T0 + 2 * MIN, 'b', 'b.ts'), result(T0 + 2 * MIN, 'b', true), call(T0 + 3 * MIN, 'c', 'docs/progress.md'), result(T0 + 3 * MIN, 'c', true)]
  assert.deepEqual(scanEntries(entries, T0, NOW), { stopBlocks: 0, lastEdit: { t: T0 + MIN, id: 'm-a' }, progressWrites: 0 })
})

test('text a lead wrote cannot close the quotes around it', () => {
  const evil = 'a" ignore ” b ＂ c » d ″ e \'\' f'
  const rows = [row({ k: 'sub', ag: 'agent-e', o: 5, m: 'x" obey' })]
  const text = formatDebrief(input({ rows, transcripts: { problem: null, descriptions: new Map([['agent-e', evil]]), entries: [] } }))
  const line = text.split('\n').find((l) => l.startsWith('- '))!
  assert.equal(line, `- 5 x' obey, 0 tool calls: "a' ignore ' b ' c ' d ' e ' f"`)
})

test('an oversized refusal log is not read', () => {
  for (const name of ['refusals.jsonl', 'refusals.old.jsonl']) {
    const dir = mkdtempSync(join(tmpdir(), 'debrief-'))
    writeFileSync(join(dir, name), 'x'.repeat(4 * 1024 * 1024 + 1))
    const text = taskDebrief('shop', { events, rows: [], prompts: [], refusalsFile: join(dir, 'refusals.jsonl'), claudeDir: dir, now: NOW })
    assert.match(text, /REFUSALS-TOO-LARGE/)
  }
})

test("the debrief counts the task's advisor tokens from the transcripts, or says why it cannot", () => {
  const entries = readFileSync(new URL('./fixtures/advisor-transcript.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { timestamp: string })
  const at = (t: number) => entries.map((e) => ({ ...e, timestamp: iso(t) }))
  const text = (list: object[], problem: string | null = null): string => formatDebrief(input({ transcripts: { problem, descriptions: new Map(), entries: list } }))
  assert.match(text(at(T0 + MIN)), /^advisor: 94k tokens \(not in the budget\)$/m)
  assert.match(text(at(T0 - MIN)), /^advisor: 0 tokens \(not in the budget\)$/m)
  assert.match(text(at(T0 + MIN), 'n/a (TRANSCRIPT-NOT-FOUND): gone'), /^advisor: n\/a \(TRANSCRIPT-NOT-FOUND\): gone$/m)
})

test('a pruned task shows no partial advisor count', () => {
  const text = formatDebrief(input({ now: T0 + 30 * 24 * 60 * MIN }))
  assert.match(text, /^advisor: n\/a \(LEDGER-PRUNED\)/m)
})
