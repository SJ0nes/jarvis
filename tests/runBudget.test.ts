import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runFile, saveRun, type RunProject } from '../src/main/run.ts'
import { runBudgetBlock, type RunBudgetInput } from '../src/main/runBudget.ts'
import { createRunProgress, runLogFile } from '../src/main/runProgress.ts'
import { createRunTools } from '../src/main/runTools.ts'

const project: RunProject = { project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [] }
const temp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-runbudget-'))

test('the budget is saved, kept when left out, and said to be n/a when never set', () => {
  const dir = temp()
  const tools = createRunTools(dir, () => ['Demo'], (n) => n, () => ({ now: at(5, 12), samples: [], usage: { fivePct: null, fiveResets: null, weekPct: null, weekResets: null, readingAt: null, perPct: null, perPctWeek: null, ceilingFive: 80, ceilingWeek: 90 } }), async () => 'n/a')
  const none = /Daily token budget: n\/a \(RUN-NO-BUDGET\): the user has not set one; no daily limit is applied\./
  assert.match(tools.save([project]), none)
  assert.match(tools.show(), none)
  assert.match(tools.save([project], 5000), /Daily token budget: 5000\./)
  assert.match(tools.save([project]), /Daily token budget: 5000\./)
  assert.match(tools.show(), /Daily token budget: 5000\./)
  for (const bad of [0, 1.5, 2_000_000_000]) assert.match(tools.save([project], bad), /Not saved: dailyTokens/)
  assert.equal(JSON.parse(readFileSync(runFile(dir), 'utf8')).dailyTokens, 5000)
})

// Local times, so the midnight is the same in any time zone.
const at = (day: number, hour: number): number => new Date(2026, 0, day, hour).getTime()
const row = (t: number, n: number) => ({ t, i: n, cw: n, o: n })
const input = (extra: Partial<RunBudgetInput> = {}): RunBudgetInput => ({
  open: { since: at(5, 9), dailyTokens: 300 },
  rows: [row(at(5, 8), 1000), row(at(5, 10), 100)],
  five: null,
  week: null,
  readingAt: null,
  lines: { five: { soft: 80, hard: 90, line: 80 }, week: { soft: 90, hard: 95, line: 90 }, why: '' },
  now: at(5, 12),
  ...extra
})

test('a set reserve line blocks from the wind-down point and names both', () => {
  const lines = { five: { soft: 84, hard: 90, line: 90 }, week: { soft: 90, hard: 95, line: 90 }, why: '' }
  const block = runBudgetBlock(input({ rows: [], lines, five: { usedPct: 85, resetsAt: at(5, 14) } }))
  assert.match(block!, /5-hour reading is at 85%, at or over 84%, where winding down starts so leads stop by the reserve line of 90%; it resets/)
})

test('a used-up budget blocks until local midnight; tokens before the run and an unset budget do not count', () => {
  assert.match(runBudgetBlock(input())!, /budget is used up \(300 of 300 tokens\); it resets .*6 Jan/)
  assert.equal(runBudgetBlock(input({ rows: [row(at(5, 8), 1000), row(at(5, 10), 99)] })), null)
  assert.equal(runBudgetBlock(input({ now: at(6, 0) })), null)
  assert.equal(runBudgetBlock(input({ open: { since: at(5, 9) } })), null)
})

test('a reading at the soft line blocks until its reset, however old', () => {
  const five = { usedPct: 80, resetsAt: at(5, 14) }
  const quiet = { rows: [], five }
  assert.match(runBudgetBlock(input(quiet))!, /5-hour reading is at 80%.*resets/)
  assert.equal(runBudgetBlock(input({ ...quiet, now: at(5, 14) })), null)
  assert.equal(runBudgetBlock(input({ rows: [], five: { ...five, usedPct: 79 } })), null)
  assert.match(runBudgetBlock(input({ rows: [], week: { usedPct: 92, resetsAt: at(9, 9) } }))!, /weekly reading/)
})

test('a reading with no reset time blocks only while fresh', () => {
  const quiet = { rows: [], five: { usedPct: 85, resetsAt: null }, readingAt: at(5, 12) }
  assert.match(runBudgetBlock(input(quiet))!, /reset time is not known/)
  assert.equal(runBudgetBlock(input({ ...quiet, now: at(5, 14) })), null)
})

test('the weekly pace holds a start when the week meter is ahead of it, unless turned off or n/a', () => {
  // Reset 9 Jan 09:00, so by the end of 5 Jan the pace allows 52%.
  const quiet = { rows: [], open: { since: at(5, 9) } }
  const week = (usedPct: number) => ({ usedPct, resetsAt: at(9, 9) })
  assert.match(runBudgetBlock(input({ ...quiet, week: week(60) }))!, /the week meter is ahead of the daily pace \(60% used, 52% allowed by the end of today\); it allows more at midnight/)
  assert.match(runBudgetBlock(input({ ...quiet, week: week(52) }))!, /ahead of the daily pace/)
  // A window that resets before midnight allows more at the reset, not at midnight.
  const early = runBudgetBlock(input({ ...quiet, week: { usedPct: 100, resetsAt: at(5, 20) } }))!
  assert.match(early, /the week resets .+, which allows more/)
  assert.doesNotMatch(early, /at midnight/)
  assert.equal(runBudgetBlock(input({ ...quiet, week: week(40) })), null)
  assert.equal(runBudgetBlock(input({ ...quiet, open: { since: at(5, 9), weeklyPace: false }, week: week(60) })), null)
  assert.match(runBudgetBlock(input({ ...quiet, open: { since: at(5, 9), weeklyPace: true }, week: week(60) }))!, /ahead of the daily pace/)
  assert.equal(runBudgetBlock(input({ ...quiet, week: null })), null)
  assert.equal(runBudgetBlock(input({ ...quiet, week: { usedPct: 60, resetsAt: null } })), null)
})

test('the open run carries the weekly pace choice only when the user made one', () => {
  const dir = temp()
  const progress = createRunProgress({ dataDir: dir, now: () => at(5, 9), say: () => {}, fileReport: () => {}, records: () => [] })
  saveRun(dir, [project], 300)
  progress.start()
  assert.deepEqual(progress.openRun(), { since: at(5, 9), dailyTokens: 300 })
  saveRun(dir, [project], undefined, false)
  assert.deepEqual(progress.openRun(), { since: at(5, 9), dailyTokens: 300, weeklyPace: false })
})

test('a run opened again the same day keeps the count, and an open budget is not raised', () => {
  const dir = temp()
  let now = at(5, 9)
  const progress = createRunProgress({ dataDir: dir, now: () => now, say: () => {}, fileReport: () => {}, records: () => [] })
  saveRun(dir, [project], 300)
  assert.equal(progress.refuseRaise(900), null)
  progress.start()
  assert.match(progress.refuseRaise(301)!, /cannot be raised/)
  assert.equal(progress.refuseRaise(200), null)
  for (const hour of [11, 13]) {
    progress.end('done')
    now = at(5, hour)
    progress.start()
    assert.deepEqual(progress.openRun(), { since: at(5, 9), dailyTokens: 300 })
  }
  progress.end('done')
  now = at(6, 9)
  progress.start()
  assert.deepEqual(progress.openRun(), { since: at(6, 9), dailyTokens: 300 })
})

test('no open run blocks nothing; unusable run files block with the reason', () => {
  assert.equal(runBudgetBlock(input({ open: null })), null)
  const dir = temp()
  const progress = createRunProgress({ dataDir: dir, now: () => at(5, 9), say: () => {}, fileReport: () => {}, records: () => [] })
  assert.equal(progress.openRun(), null)
  saveRun(dir, [project], 7)
  assert.equal(progress.openRun(), null)
  assert.match(progress.start(), /Daily token budget: 7\./)
  assert.deepEqual(progress.openRun(), { since: at(5, 9), dailyTokens: 7 })
  writeFileSync(runFile(dir), 'x')
  assert.match(runBudgetBlock(input({ open: progress.openRun() }))!, /RUN-INVALID/)
  writeFileSync(runLogFile(dir), 'x')
  assert.match(runBudgetBlock(input({ open: progress.openRun() }))!, /RUNLOG-INVALID/)
})
