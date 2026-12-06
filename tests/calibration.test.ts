import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { record } from '../src/main/checkin.ts'
import {
  calibrationReport, committedFor, estimatesReport, learnedRatio, MARGIN, MIN_RATIO, ratioSpread, ratioStats, samplesFrom, sizeBand, stillToUse, taskNeed, type Sample
} from '../src/main/calibration.ts'

const s = (model: string, est: number, used: number, outcome = 'done', estMin = 30, usedMin = 6): Sample => ({
  model, estimateTokens: est, usedTokens: used, estimateMinutes: estMin, usedMinutes: usedMin, outcome
})
const many = (n: number, model: string, est: number, ratio: number, outcome = 'done'): Sample[] => Array.from({ length: n }, () => s(model, est, est * ratio, outcome))

test('ratio stats give the median and 75th percentile, and say nothing for an empty list', () => {
  assert.deepEqual(ratioStats([]), { n: 0, median: null, p75: null })
  assert.deepEqual(ratioStats([0.5]), { n: 1, median: 0.5, p75: 0.5 })
  const r = ratioStats([0.2, 0.4, 0.3, 0.9])
  assert.equal(r.n, 4)
  assert.equal(r.median, 0.35)
  assert.equal(r.p75, 0.4)
})

test('the spread covers every evidence sample, interpolated, and needs ten of them', () => {
  // Ratios 0.1 to 1.1, newest last and unsorted order must not matter.
  const all = [11, 3, 1, 2, 4, 5, 6, 7, 8, 9, 10].map((n) => s('sonnet', 1000, n * 100))
  const got = ratioSpread(all, 'tokens')!
  assert.equal(got.n, 11)
  for (const [value, want] of [[got.p10, 0.2], [got.median, 0.6], [got.p90, 1]]) assert.ok(Math.abs(value - want) < 1e-9, `${value} ${want}`)
  const ten = ratioSpread(all.slice(1), 'tokens')!
  assert.ok(Math.abs(ten.median - 0.55) < 1e-9)
  assert.equal(ratioSpread(all.slice(2), 'tokens'), null)
  // A task cut short under its estimate is not evidence.
  assert.equal(ratioSpread([...all.slice(2), s('sonnet', 1000, 100, 'stopped')], 'tokens'), null)
  assert.equal(ratioSpread(all, 'minutes')!.median, 0.2)
})

test('sizes split at 300k tokens', () => {
  assert.equal(sizeBand(300_000), 'small')
  assert.equal(sizeBand(300_001), 'large')
})

test('samples join a task end to its start for the model', () => {
  const ev = [
    { kind: 'task-start', taskId: 'a', model: 'claude-sonnet-5-5' },
    { kind: 'task-end', taskId: 'a', estimate: { minutes: 10, tokens: 100 }, used: { minutes: 2, tokens: 40 }, outcome: 'done' },
    { kind: 'task-end', taskId: 'b', estimate: { minutes: 10, tokens: 100 }, used: { minutes: 2, tokens: 40 }, outcome: 'done' }
  ]
  const out = samplesFrom(ev)
  assert.equal(out.length, 2)
  assert.equal(out[0].model, 'sonnet')
  assert.equal(out[1].model, 'unknown')
})

test('no ratio is learned from fewer than five comparable tasks, and the reason says so', () => {
  const r = learnedRatio(many(4, 'sonnet', 200_000, 0.4), 'tokens', { model: 'sonnet', estimateTokens: 200_000 })
  assert.equal(r.value, null)
  assert.match(r.basis, /not learned yet.*4 of 5/)
})

test('the ratio comes from the same model and size, then the same model, then all tasks', () => {
  const all = [...many(5, 'sonnet', 200_000, 0.3), ...many(6, 'sonnet', 900_000, 0.5), ...many(2, 'opus', 900_000, 0.8), ...many(3, 'haiku', 100_000, 0.5)]
  const small = learnedRatio(all, 'tokens', { model: 'sonnet', estimateTokens: 100_000 })
  assert.equal(small.value, 0.3)
  assert.match(small.basis, /small sonnet tasks, 5 finished/)
  const large = learnedRatio(all, 'tokens', { model: 'sonnet', estimateTokens: 900_000 })
  assert.equal(large.value, 0.5)
  // Opus has two, so it falls back to every finished task (16, of which the latest 5 count).
  const opus = learnedRatio(all, 'tokens', { model: 'opus', estimateTokens: 900_000 })
  assert.equal(opus.n, 5)
  assert.match(opus.basis, /all finished tasks/)
})

test('a redirected or stopped task is left out unless it already used more than its estimate', () => {
  const base = many(5, 'sonnet', 200_000, 0.4)
  const early = many(20, 'sonnet', 200_000, 0.02, 'redirected')
  const r = learnedRatio([...base, ...early], 'tokens', { model: 'sonnet', estimateTokens: 200_000 })
  assert.equal(r.n, 5)
  assert.equal(r.value, 0.4)
  // Stopped after using 1.5 times its estimate: that proves an underestimate, so it counts.
  const over = learnedRatio([...base.slice(1), s('sonnet', 200_000, 300_000, 'stopped')], 'tokens', { model: 'sonnet', estimateTokens: 200_000 })
  assert.equal(over.n, 5)
  assert.equal(over.value, 0.4)
})

test('a running lead reserves what is left of its estimate times the ratio, never its budget', () => {
  assert.equal(stillToUse(1_200_000, 365_000, 0.6), Math.round(835_000 * 0.6))
  assert.equal(stillToUse(1_200_000, 365_000, null), 835_000)
  // Past its estimate it runs on to its soft budget (twice the estimate): half of what is left of that.
  assert.equal(stillToUse(100_000, 150_000, 0.5), 25_000)
  assert.equal(stillToUse(100_000, 250_000, 0.5), 0)
})

test('the new task is sized by the median ratio plus a margin, never below the floor', () => {
  assert.equal(taskNeed(300_000, null), Math.round(300_000 * (1 + MARGIN)))
  assert.equal(taskNeed(300_000, 0.4), Math.round(300_000 * 0.4 * (1 + MARGIN)))
  assert.equal(taskNeed(300_000, 0.05), Math.round(300_000 * MIN_RATIO * (1 + MARGIN)))
})

test('the new task is sized by the median, so a calibrated estimate is not padded twice', () => {
  const r = learnedRatio([0.3, 0.3, 0.4, 0.9, 0.9].map((x) => s('sonnet', 200_000, 200_000 * x)), 'tokens', { model: 'sonnet', estimateTokens: 200_000 })
  assert.equal(r.value, 0.4)
  // At ratio 1 (the Director already sizes by the ratio) the need is the estimate plus the margin only.
  assert.equal(taskNeed(300_000, 1), Math.round(300_000 * (1 + MARGIN)))
})

test('a lead past its estimate reserves half of what is left of its budget, and the parts add up to the total', () => {
  const c = committedFor([
    { id: 'lead-a', estimate: 100_000, used: 150_000, ratio: 0.5 },
    { id: 'lead-b', estimate: 333_333, used: 100_000, ratio: 0.5 }
  ])
  assert.match(c.note, /lead-a: past its estimate: half of what is left of its budget \(200k - used 150k = 50k × 0\.5 = 25k\)/)
  assert.match(c.note, /lead-b: est 333k - used 100k = 233k × 0\.50 = 117k/)
  assert.equal(c.tokens, Math.round((25_000 + 116_666.5) * (1 + MARGIN)))
})

test('the committed figure shows how it was made up', () => {
  const none = committedFor([])
  assert.equal(none.tokens, 0)
  const c = committedFor([{ id: 'lead-a', estimate: 1_200_000, used: 365_000, ratio: 0.6 }, { id: 'lead-b', estimate: 100_000, used: 20_000, ratio: null }])
  assert.equal(c.tokens, Math.round((835_000 * 0.6 + 80_000) * (1 + MARGIN)))
  assert.match(c.note, /lead-a: est 1\.2M - used 365k = 835k × 0\.60/)
  assert.match(c.note, /lead-b: est 100k - used 20k = 80k × 1 \(ratio not learned yet\)/)
  assert.match(c.note, /15% margin/)
})

test('estimates report: history, ratios by kind, one line of advice', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jarvis-cal-')), 'tasks.jsonl')
  assert.match(estimatesReport(file), /No finished tasks yet/)
  for (let i = 0; i < 6; i++) {
    record(file, { kind: 'task-start', taskId: `t${i}`, lead: 'lead-x', model: 'sonnet' })
    record(file, { kind: 'task-end', taskId: `t${i}`, lead: 'lead-x', estimate: { minutes: 20, tokens: 200_000 }, used: { minutes: 4, tokens: 70_000 }, outcome: 'done' })
  }
  record(file, { kind: 'task-start', taskId: 'r', lead: 'lead-x', model: 'sonnet' })
  record(file, { kind: 'task-end', taskId: 'r', lead: 'lead-x', estimate: { minutes: 20, tokens: 200_000 }, used: { minutes: 1, tokens: 1_000 }, outcome: 'redirected' })
  const out = estimatesReport(file)
  assert.match(out, /lead-x: estimated 20 min \/ 200000 tokens/)
  assert.match(out, /small sonnet \(5 tasks\): tokens 0\.35.*minutes 0\.20/)
  assert.match(out, /redirected, stopped/)
  assert.match(out, /so the median may lean high/)
  assert.match(out, /Advice: small sonnet tasks have used about 0\.35 of your token estimates: size them lower/)
})

const inProject = (project: string, list: Sample[]): Sample[] => list.map((x) => ({ ...x, project }))

test('samples take the project from the lead on the task start', () => {
  const ev = [
    { kind: 'task-start', taskId: 'a', lead: 'lead-x', model: 'sonnet' },
    { kind: 'task-end', taskId: 'a', estimate: { minutes: 10, tokens: 100 }, used: { minutes: 2, tokens: 40 }, outcome: 'done' },
    { kind: 'task-end', taskId: 'b', estimate: { minutes: 10, tokens: 100 }, used: { minutes: 2, tokens: 40 }, outcome: 'done' }
  ]
  const out = samplesFrom(ev)
  assert.equal(out[0].project, 'lead-x')
  assert.equal(out[1].project, undefined)
})

test('a project with five finished tasks gets its own ratio first; with fewer it falls back to the kind tiers', () => {
  const kind = { model: 'sonnet', estimateTokens: 200_000 }
  const other = inProject('lead-b', many(6, 'sonnet', 200_000, 0.9))
  const mine5 = inProject('lead-a', many(5, 'sonnet', 200_000, 0.5))
  const r = learnedRatio([...other, ...mine5], 'tokens', { ...kind, project: 'lead-a' })
  assert.equal(r.value, 0.5)
  assert.equal(r.n, 5)
  assert.match(r.basis, /lead-a tasks, 5 finished/)
  const mine4 = inProject('lead-a', many(4, 'sonnet', 200_000, 0.5))
  const f = learnedRatio([...mine4, ...other],'tokens', { ...kind, project: 'lead-a' })
  assert.equal(f.value, 0.9)
  assert.match(f.basis, /small sonnet tasks/)
  // Without a project the ratio is the kind's, as before.
  assert.equal(learnedRatio([...other, ...mine5], 'tokens', kind).value, 0.5)
})

test('the project tier uses only its latest five and leaves out cut-short tasks', () => {
  const list = [...inProject('lead-a', many(5, 'sonnet', 200_000, 0.3)), ...inProject('lead-a', many(5, 'opus', 200_000, 0.6)), ...inProject('lead-a', many(9, 'sonnet', 200_000, 0.01, 'redirected'))]
  const r = learnedRatio(list, 'tokens', { model: 'haiku', estimateTokens: 900_000, project: 'lead-a' })
  assert.equal(r.value, 0.6)
  assert.equal(r.n, 5)
})

test('the report has a line per project with five tasks, and n/a with the count for one with fewer', () => {
  const list = [...inProject('lead-a', many(5, 'sonnet', 200_000, 0.5)), ...inProject('lead-b', many(2, 'sonnet', 200_000, 0.9))]
  const out = calibrationReport(list)
  assert.match(out, /project lead-a \(5 tasks\): tokens 0\.50/)
  assert.match(out, /project lead-b \(2 tasks\): tokens n\/a \(only 2 of 5 comparable tasks, not learned yet\)/)
})

test('only the most recent tasks of a kind count, so a Director that starts sizing by the ratio is soon heard', () => {
  // Five old tasks at 0.3, then five new ones at 1.0: the ratio follows the new five.
  const all = [...many(5, 'sonnet', 200_000, 0.3), ...many(5, 'sonnet', 200_000, 1)]
  const r = learnedRatio(all, 'tokens', { model: 'sonnet', estimateTokens: 200_000 })
  assert.equal(r.value, 1)
  assert.equal(r.n, 5)
  const report = calibrationReport(all)
  assert.match(report, /small sonnet \(5 tasks\): tokens 1\.00/)
})
