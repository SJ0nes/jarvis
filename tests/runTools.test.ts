import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runFile, type RunProject } from '../src/main/run.ts'
import type { Sample } from '../src/main/calibration.ts'
import { createRunTools, type ForecastData } from '../src/main/runTools.ts'

const names = ['Alpha', 'Beta']
const NO_BUDGET = 'Daily token budget: n/a (RUN-NO-BUDGET): the user has not set one; no daily limit is applied.'
const PACE_ON = 'Weekly pace hold: on, but n/a (WEEK-PACE-NA): the week meter has no reading'
const data = (samples: Sample[] = []): ForecastData => ({
  now: 0,
  samples,
  usage: { fivePct: null, fiveResets: null, weekPct: null, weekResets: null, readingAt: null, perPct: null, perPctWeek: null, ceilingFive: 80, ceilingWeek: 90 }
})
const setup = (samples: Sample[] = []) => {
  const d = mkdtempSync(join(tmpdir(), 'jarvis-run-'))
  return { d, tools: createRunTools(d, () => names, (n) => names.find((x) => x.toLowerCase() === n.trim().toLowerCase()), () => data(samples), async () => ({ ac: 1800, dc: 0 })) }
}
const project = (over: Partial<RunProject> = {}): RunProject => ({ project: 'Alpha', goal: 'Finish it', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [], ...over })
const sample: Sample = { model: 'sonnet', estimateTokens: 1000, usedTokens: 1000, estimateMinutes: 10, usedMinutes: 10, outcome: 'done' }

test('save uses the map spelling and show reads it back in priority order, one line per entry', () => {
  const { tools } = setup()
  assert.equal(tools.show(), 'No run agreement is saved.')
  const said = tools.save([
    project({ project: 'beta', priority: 2 }),
    project({ project: 'ALPHA', goal: 'Finish\n it', limits: ['no\ndeploys'], worthwhile: ['more tests'], decisions: [{ question: 'Which\none?', answer: 'The  first' }] })
  ])
  assert.equal(said, `Saved the run agreement, in priority order: Alpha, Beta. Nothing was started. ${NO_BUDGET} ${PACE_ON}`)
  const shown = tools.show().split('\n')
  assert.match(shown[0], /^Run agreement saved \d{4}-/)
  assert.deepEqual(shown.slice(1), [
    NO_BUDGET,
    PACE_ON,
    '1. Alpha', '  Goal: Finish it', '  Limits:', '  - no deploys', '  Worthwhile extra work:', '  - more tests', '  Decided up front:', '  - Which one? -> The first', '  Tasks: none',
    '2. Beta', '  Goal: Finish it', '  Limits: none', '  Worthwhile extra work: none', '  Decided up front: none', '  Tasks: none'
  ])
})

test('save and show give the pace line with the week reading, n/a with a reason, or off', () => {
  const day = (n: number, h: number): number => new Date(2026, 0, n, h).getTime()
  const withWeek = (weekPct: number | null, weekResets: number | null) => {
    const d = mkdtempSync(join(tmpdir(), 'jarvis-run-'))
    const forecastData = (): ForecastData => ({ ...data(), now: day(5, 12), usage: { ...data().usage, weekPct, weekResets } })
    return createRunTools(d, () => names, (n) => names.find((x) => x.toLowerCase() === n.trim().toLowerCase()), forecastData, async () => ({ ac: 1800, dc: 0 }))
  }
  const ok = withWeek(46, day(9, 9))
  assert.match(ok.save([project()]), /Weekly pace hold: on\. Weekly pace: 46% of the week used; up to 52% by the end of today; 3\.9 days to the reset\./)
  assert.match(ok.show(), /Weekly pace hold: on\. Weekly pace: 46% of the week used/)
  const noReset = withWeek(46, null)
  noReset.save([project()])
  assert.match(noReset.show(), /Weekly pace hold: on, but n\/a \(WEEK-PACE-NA\): the week meter gives no reset time/)
  assert.match(ok.save([project()], undefined, false), /Weekly pace hold: off \(the user turned it off\)\.$/)
})

test('show lists tasks with estimate, dependencies, approver and needs', () => {
  const { tools } = setup()
  const said = tools.save([
    project({
      tasks: [
        { id: 'a', title: 'Pick\nit', minutes: 30, tokens: 200_000, after: [], approvedBy: 'user', needs: 'a cherry-pick' },
        { id: 'b', title: 'Test\nit', minutes: 15, tokens: 30_000, after: ['a'], approvedBy: 'director', reason: 'it\ncrashes', benefit: 'no crash', finishTest: 'a test  passes', serves: 'finish it', kind: 'fault' }
      ]
    })
  ])
  assert.equal(said, `Saved the run agreement, in priority order: Alpha. Nothing was started. ${NO_BUDGET} ${PACE_ON}\n- Alpha, added by the Director: Test it (15% of its plan tokens)`)
  assert.deepEqual(tools.show().split('\n').slice(-3), [
    '  Tasks:',
    '  1. [a] Pick it: 30 min, 200k tokens; after nothing; approved by user; needs a cherry-pick',
    '  2. [b] Test it: 15 min, 30k tokens; after a; added by the Director; kind: fault; reason: it crashes; benefit: no crash; serves: finish it; finish test: a test passes'
  ])
})

test('forecast says the line and its notes, or why there is none', () => {
  const tasks = [{ id: 'a', title: 'Fix', minutes: 30, tokens: 1000, after: [], approvedBy: 'user' as const }]
  const { d, tools } = setup(Array.from({ length: 10 }, () => sample))
  assert.equal(tools.forecast(), 'No run agreement is saved.')
  tools.save([project({ tasks })])
  const said = tools.forecast().split('\n')
  assert.equal(said[0], '30–30 min of agreed work across 1 project, sure time n/a (SURE-LIMITS-UNKNOWN): plan limits could not be read; no stop predicted.')
  assert.match(said[1], /^Note: There is no plan reading/)
  writeFileSync(runFile(d), 'torn')
  assert.match(tools.forecast(), /^n\/a \(RUN-INVALID\)/)
  const few = setup([sample])
  few.tools.save([project({ tasks })])
  assert.match(few.tools.forecast(), /^n\/a \(FORECAST-NO-SPREAD\)/)
})

test('the pre-leave check says its line first, then the rest, and writes only its forecast event', async () => {
  const { d, tools } = setup(Array.from({ length: 10 }, () => sample))
  assert.equal(await tools.preLeave(8), 'No run agreement is saved.')
  assert.deepEqual(readdirSync(d), [])
  tools.save([project({ tasks: [{ id: 'a', title: 'Fix', minutes: 30, tokens: 1000, after: [], approvedBy: 'user', needs: 'a press' }] })])
  const before = readFileSync(runFile(d), 'utf8')
  assert.deepEqual((await tools.preLeave(8)).split('\n').slice(0, 7), [
    'No: 0 min sure of the 8 h asked, 8 h short; first stop is Alpha task 1 needing a press; the PC sleeps after 30 min idle on mains.',
    'Forecast: 30–30 min of agreed work across 1 project, at least 0 min sure; first likely stop: Alpha task 1 (Fix) needs a press.',
    'Shortfall: 8 h',
    'Open up-front decisions, in order ("adds" is on top of those listed above it, "alone" is answering only that one); the user chooses which to answer:',
    '  1. Alpha task 1 (Fix) needs a press: adds n/a (GAIN-UNKNOWN): the sure time is n/a, alone n/a (GAIN-UNKNOWN): the sure time is n/a',
    'The PC sleeps: on mains after 30 min idle; on battery never.',
    'Note: There is no plan reading, so no usage-limit waits are counted and the weekly limit is not checked.'
  ])
  assert.match(await tools.preLeave(0), /^Not checked: /)
  assert.equal(readFileSync(runFile(d), 'utf8'), before)
  assert.deepEqual(readdirSync(d).sort(), ['events.jsonl', 'run.json'])
  assert.deepEqual(readFileSync(join(d, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { kind: string }).kind), ['forecast'])
  writeFileSync(runFile(d), 'torn')
  assert.match(await tools.preLeave(8), /^n\/a \(RUN-INVALID\)/)
})

test('an unknown or repeated project refuses the whole save', () => {
  const { tools } = setup()
  assert.equal(tools.save([project(), project({ project: 'Nope', priority: 2 })]), 'Not saved: no project named Nope. Projects: Alpha, Beta.')
  assert.match(tools.save([project(), project({ project: ' alpha', priority: 2 })]), /^Not saved: Alpha: the project is listed twice/)
  assert.equal(tools.show(), 'No run agreement is saved.')
})

test('an unreadable agreement is shown as n/a', () => {
  const { d, tools } = setup()
  writeFileSync(runFile(d), 'torn')
  assert.match(tools.show(), /^n\/a \(RUN-INVALID\)/)
})
