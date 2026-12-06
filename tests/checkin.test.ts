import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { advisorTokens, budgetFor, chargedMinutes, checkLead, progressAge, describeFlags, estimateHistory, nearMessage, pauseMessage, record, tokensByModel, tokensUsed, type LeadSnapshot } from '../src/main/checkin.ts'

const H = 60 * 60_000
const task = { taskId: 't1', lead: 'lead-x', goal: 'g', estimate: { minutes: 30, tokens: 100_000 }, budget: budgetFor({ minutes: 30, tokens: 100_000 }), startedAt: 0 }
const snap = (o: Partial<LeadSnapshot>): LeadSnapshot => ({ id: 'lead-x', name: 'X lead', status: 'working', task, tokens: 0, progressChanged: 0, transcriptChanged: 0, ...o })

test('budgets start at twice the estimate', () => {
  assert.deepEqual(task.budget, { minutes: 60, tokens: 200_000 })
})

test('a lead on track raises nothing', () => {
  assert.deepEqual(checkLead(snap({ tokens: 50_000, progressChanged: 0.3 * H, transcriptChanged: 0.4 * H }), 0.5 * H), [])
})

test('running over time or tokens is flagged with the figures', () => {
  const f = checkLead(snap({ tokens: 210_000, progressChanged: 0.9 * H, transcriptChanged: 0.9 * H }), 1.05 * H)
  assert.deepEqual(f.map((x) => x.kind === 'over-budget' && x.what), ['time', 'tokens'])
  assert.match(pauseMessage(f[1] as never), /used 210000 of your 200000-token budget/)
})

test('minutes held by a plan hold are not charged against the time budget', () => {
  const now = (70 / 60) * H
  const kinds = (t: typeof task & { heldMs?: number }, holdSince: number | null = null) => checkLead(snap({ task: t, progressChanged: now, transcriptChanged: now }), now, holdSince).map((x) => x.kind)
  assert.deepEqual(kinds(task), ['over-budget'])
  assert.deepEqual(kinds({ ...task, heldMs: 30 * 60_000 }), [])
  // A hold still standing counts from when it began.
  assert.deepEqual(kinds(task, 40 * 60_000), [])
  assert.equal(chargedMinutes({ startedAt: 10 * 60_000 }, 70 * 60_000, 40 * 60_000), 30)
})

test('a working lead with no progress note or no activity for an hour is flagged', () => {
  const f = checkLead(snap({ task: { ...task, budget: { minutes: 600, tokens: 1e9 } }, progressChanged: 0, transcriptChanged: 0.2 * H }), 1.3 * H)
  assert.deepEqual(f.map((x) => x.kind), ['no-progress-note', 'silent'])
  assert.match(describeFlags('X lead', 'lead-x', f), /no progress note for 78 minutes; no activity for 66 minutes/)
  assert.deepEqual(checkLead(snap({ task: null, status: 'done', progressChanged: 0 }), 5 * H), [])
})

test("tokens include the session's sub-agents", () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-tok-'))
  const line = (id: string, u: object, model = 'claude-sonnet-5-5') => JSON.stringify({ type: 'assistant', message: { id, model, usage: u } })
  writeFileSync(join(dir, 's1.jsonl'), [line('m1', { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 10 }), line('m1', { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 10 })].join('\n'))
  mkdirSync(join(dir, 's1', 'subagents'), { recursive: true })
  writeFileSync(join(dir, 's1', 'subagents', 'agent-a.jsonl'), line('m2', { input_tokens: 1, cache_creation_input_tokens: 50, output_tokens: 4 }, 'claude-haiku-5-5'))
  assert.equal(tokensUsed(join(dir, 's1.jsonl')), 112 + 55)
  assert.deepEqual(tokensByModel(join(dir, 's1.jsonl')), { 'claude-sonnet-5-5': 112, 'claude-haiku-5-5': 55 })
  assert.equal(tokensUsed(null), 0)
})

test("a task's split by model counts only lines from its start, sub-agents' too", () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-since-'))
  const since = Date.parse('2026-01-01T12:00:00.000Z')
  const line = (id: string, at: number | null, output: number, model = 'claude-sonnet-5-5') =>
    JSON.stringify({ type: 'assistant', ...(at === null ? {} : { timestamp: new Date(at).toISOString() }), message: { id, model, usage: { output_tokens: output } } })
  writeFileSync(join(dir, 's1.jsonl'), [line('m1', since - 1, 1000), line('m2', since, 10), line('m3', since + 5, 20), line('m4', null, 500)].join('\n'))
  mkdirSync(join(dir, 's1', 'subagents'), { recursive: true })
  writeFileSync(join(dir, 's1', 'subagents', 'agent-a.jsonl'), [line('a1', since - 60_000, 700, 'claude-haiku-5-5'), line('a2', since + 1, 7, 'claude-haiku-5-5')].join('\n'))
  assert.deepEqual(tokensByModel(join(dir, 's1.jsonl'), since), { 'claude-sonnet-5-5': 30, 'claude-haiku-5-5': 7 })
})

test('the estimate history shows estimate against use', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jarvis-hist-')), 'tasks.jsonl')
  assert.equal(estimateHistory(file), 'No finished tasks yet.')
  record(file, { kind: 'task-start', lead: 'lead-x' })
  record(file, { kind: 'task-end', lead: 'lead-x', estimate: { minutes: 30, tokens: 100000 }, used: { minutes: 45, tokens: 130000 }, outcome: 'done' })
  assert.equal(estimateHistory(file), 'lead-x: estimated 30 min / 100000 tokens, used 45 min / 130000 tokens (done)')
})

test('at 80% of a budget the lead is warned, not paused', () => {
  const f = checkLead(snap({ tokens: 170_000, progressChanged: 0.5 * H, transcriptChanged: 0.5 * H }), 0.5 * H)
  assert.deepEqual(f.map((x) => `${x.kind}:${'what' in x ? x.what : ''}`), ['near-budget:tokens'])
  assert.match(nearMessage(f[0] as never), /used 170000 of your 200000-token budget\. Carry on/)
})

test('progressAge measures from the later of the task start and the note change', () => {
  assert.equal(progressAge(null, 10, 100), 90)
  assert.equal(progressAge(5, 10, 100), 90)
  assert.equal(progressAge(40, 10, 100), 60)
})

test('an old progress file does not flag a task that just started', () => {
  const t = { ...task, startedAt: 10 * H - 2 * 60_000, budget: { minutes: 600, tokens: 1e9 } }
  assert.deepEqual(checkLead(snap({ task: t, progressChanged: 8 * H, transcriptChanged: 10 * H }), 10 * H), [])
})

test('a task with a note untouched for an hour is flagged, measured from the later change', () => {
  const t = { ...task, startedAt: 0, budget: { minutes: 600, tokens: 1e9 } }
  assert.deepEqual(checkLead(snap({ task: t, progressChanged: 0, transcriptChanged: 2 * H }), 2 * H), [{ kind: 'no-progress-note', minutes: 120 }])
  assert.deepEqual(checkLead(snap({ task: t, progressChanged: 1.5 * H, transcriptChanged: 2 * H }), 2 * H), [])
  assert.deepEqual(checkLead(snap({ task: t, progressChanged: 0.5 * H, transcriptChanged: 2 * H }), 2 * H), [{ kind: 'no-progress-note', minutes: 90 }])
})

test('with no task there is no no-progress-note flag', () => {
  assert.deepEqual(checkLead(snap({ task: null, progressChanged: 0, transcriptChanged: 0 }), 2 * H).map((x) => x.kind), ['silent'])
})

test("advisor tokens are counted once per message, sub-agents included, and are not in the session's tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-adv-'))
  const fixture = new URL('./fixtures/advisor-transcript.jsonl', import.meta.url)
  copyFileSync(fixture, join(dir, 's1.jsonl'))
  assert.equal(advisorTokens(join(dir, 's1.jsonl')), 94_323)
  assert.equal(tokensUsed(join(dir, 's1.jsonl')), 3260 + 153)
  mkdirSync(join(dir, 's1', 'subagents'), { recursive: true })
  copyFileSync(fixture, join(dir, 's1', 'subagents', 'agent-a.jsonl'))
  assert.equal(advisorTokens(join(dir, 's1.jsonl')), 2 * 94_323)
  assert.equal(advisorTokens(null), 0)
})

test('an unchanged transcript is not read again for advisor tokens, and an appended one is re-counted', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jarvis-adv-cache-')), 's1.jsonl')
  const text = readFileSync(new URL('./fixtures/advisor-transcript.jsonl', import.meta.url), 'utf8')
  const at = new Date('2026-11-24T14:00:00Z')
  writeFileSync(file, text)
  utimesSync(file, at, at)
  assert.equal(advisorTokens(file), 94_323)
  // Same size and time with other figures: only a second read would see them.
  writeFileSync(file, text.replaceAll('84126', '10000'))
  utimesSync(file, at, at)
  assert.equal(advisorTokens(file), 94_323)
  appendFileSync(file, text.replaceAll('msg_fixture_advised_0001', 'msg_fixture_advised_0003'))
  assert.equal(advisorTokens(file), 20_197 + 94_323)
})
