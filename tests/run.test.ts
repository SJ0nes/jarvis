import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paceLine, readRun, runFile, saveRun, type RunProject, type RunTask } from '../src/main/run.ts'

const dir = (): string => mkdtempSync(join(tmpdir(), 'jarvis-run-'))
const project = (over: Partial<RunProject> = {}): RunProject => ({ project: 'Alpha', goal: 'Finish it', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [], ...over })
const task = (over: Partial<RunTask> = {}): RunTask => ({ id: 'a', title: 'First', minutes: 30, tokens: 1000, after: [], approvedBy: 'user', ...over })

const said = { reason: 'it crashes', benefit: 'no crash', finishTest: 'a test passes', serves: 'finish it', kind: 'fault' }
const extra = (over: Partial<RunTask> = {}): RunTask => task({ id: 'b', tokens: 200, approvedBy: 'director', ...said, ...over })

test('a task graph is trimmed, keeps only its own fields and reads back', () => {
  const d = dir()
  const saved = saveRun(d, [
    project({
      tasks: [
        { ...task({ id: ' a ', title: ' First ', needs: ' a press ', ...said }), extra: 1 } as RunTask,
        extra({ after: [' a '], reason: ' it crashes ' }),
        task({ id: 'c', after: ['a', 'b'] })
      ]
    })
  ])
  assert.ok(!('refused' in saved))
  // The user's own task keeps none of the added fields.
  assert.deepEqual(saved.projects[0].tasks, [task({ title: 'First', needs: 'a press' }), extra({ after: ['a'] }), task({ id: 'c', after: ['a', 'b'] })])
  assert.deepEqual(readRun(d), saved)
})

test('an added task that fails the test is refused on save and on read', () => {
  const d = dir()
  const bad = project({ tasks: [task(), extra({ kind: 'docs' })] })
  const r = saveRun(d, [bad])
  assert.ok('refused' in r)
  assert.match(r.refused, /^Alpha: task b: .*docs nobody asked for/)
  assert.equal(readRun(d), null)
  writeFileSync(runFile(d), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), projects: [bad] }))
  assert.match(readRun(d) as string, /^n\/a \(RUN-INVALID\).*docs nobody asked for/)
})

test('a run saved without tasks reads with none', () => {
  const d = dir()
  const { tasks: _, ...old } = project()
  writeFileSync(runFile(d), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), projects: [old] }))
  const r = readRun(d)
  assert.ok(r && typeof r !== 'string')
  assert.deepEqual(r.projects[0].tasks, [])
})

test('a wrong task graph is refused by project and reason', () => {
  const d = dir()
  for (const [tasks, why] of [
    [undefined, /tasks must be a list/],
    [[task({ id: ' ' })], /task number 1 needs an id and a title/],
    [[task({ title: '' })], /task number 1 needs an id and a title/],
    [[task(), task({ id: ' a' })], /task a: the id is used twice/],
    [[task({ minutes: 0 })], /minutes/],
    [[task({ minutes: Infinity })], /minutes/],
    [[task({ tokens: -1 })], /tokens/],
    [[task({ tokens: NaN })], /tokens/],
    [[task({ minutes: 10_001 })], /minutes .* at most 10000/],
    [[task({ tokens: 1_000_000_001 })], /tokens .* at most 1000000000/],
    [[task({ after: undefined })], /after must be a list/],
    [[task({ after: ['zz'] })], /after names zz/],
    [[task({ after: ['a'] })], /after itself/],
    [[task({ after: ['b'] }), task({ id: 'b', after: ['c'] }), task({ id: 'c', after: ['a'] })], /cycle/],
    [[task({ approvedBy: 'lead' as 'user' })], /approvedBy/],
    [[task({ needs: '  ' })], /needs is blank/]
  ] as [RunTask[], RegExp][]) {
    const r = saveRun(d, [project({ tasks })])
    assert.ok('refused' in r, String(why))
    assert.match(r.refused, /^Alpha: /)
    assert.match(r.refused, why)
  }
  assert.equal(readRun(d), null)
})

test('a run is saved, trimmed, sorted by priority and read back', () => {
  const d = join(dir(), 'made')
  const saved = saveRun(d, [
    project({ project: ' Beta ', goal: ' Tidy ', priority: 3 }),
    project({ limits: [' no deploys '], worthwhile: ['more tests'], decisions: [{ question: ' Which? ', answer: ' The first ' }] })
  ])
  assert.ok(!('refused' in saved))
  assert.deepEqual(saved.projects, [
    project({ limits: ['no deploys'], worthwhile: ['more tests'], decisions: [{ question: 'Which?', answer: 'The first' }] }),
    project({ project: 'Beta', goal: 'Tidy', priority: 3 })
  ])
  assert.deepEqual(readRun(d), saved)
  assert.deepEqual(readdirSync(d), ['run.json'])
})

test('no file is null; a file that cannot be read or is wrong is n/a', () => {
  const d = dir()
  assert.equal(readRun(d), null)
  const at = new Date().toISOString()
  for (const [content, why] of [
    ['{"version":1,', /not valid JSON/],
    ['null', /version 1/],
    [JSON.stringify({ version: 2, savedAt: at, projects: [project()] }), /version 1/],
    [JSON.stringify({ version: 1, projects: [project()] }), /savedAt/],
    [JSON.stringify({ version: 1, savedAt: at, projects: [] }), /at least one project/],
    [JSON.stringify({ version: 1, savedAt: at, projects: [project(), project({ project: 'Beta', goal: '', priority: 2 })] }), /Beta: the goal/]
  ] as const) {
    writeFileSync(runFile(d), content)
    const r = readRun(d)
    assert.equal(typeof r, 'string', content)
    assert.match(r as string, /^n\/a \(RUN-INVALID\)/)
    assert.match(r as string, why)
  }
  const blocked = dir()
  mkdirSync(runFile(blocked))
  assert.match(readRun(blocked) as string, /^n\/a \(RUN-UNREADABLE\)/)
})

test('each wrong field is refused by project and field, and the old file is kept', () => {
  const d = dir()
  saveRun(d, [project()])
  const before = readFileSync(runFile(d), 'utf8')
  const beta = (over: Record<string, unknown>): RunProject[] => [project(), project({ project: 'Beta', priority: 2, ...over })]
  for (const [input, why] of [
    [[], /at least one project/],
    [beta({ project: '  ' }), /project number 2: the project name/],
    [beta({ goal: ' ' }), /Beta: the goal/],
    [beta({ project: 'ALPHA' }), /ALPHA: the project is listed twice/],
    [beta({ priority: 0 }), /Beta: the priority/],
    [beta({ priority: 1.5 }), /Beta: the priority/],
    [beta({ priority: 1 }), /Beta: the priority 1 is already Alpha's/],
    [beta({ limits: 'none' }), /Beta: limits/],
    [beta({ worthwhile: [' '] }), /Beta: worthwhile/],
    [beta({ decisions: undefined }), /Beta: decisions/],
    [beta({ decisions: [{ question: 'Which?', answer: ' ' }] }), /Beta: decisions/],
    [beta({ decisions: [{ answer: 'yes' }] }), /Beta: decisions/]
  ] as [RunProject[], RegExp][]) {
    const r = saveRun(d, input)
    assert.ok('refused' in r, String(why))
    assert.match(r.refused, why)
    assert.equal(readFileSync(runFile(d), 'utf8'), before)
  }
})

test('a save that cannot be written is refused and keeps the old agreement', () => {
  const d = dir()
  saveRun(d, [project()])
  const before = readFileSync(runFile(d), 'utf8')
  // A folder where the temp file would go makes the write fail.
  mkdirSync(`${runFile(d)}.${process.pid}.tmp`)
  const r = saveRun(d, [project({ goal: 'Other' })])
  assert.ok('refused' in r)
  assert.match(r.refused, /^n\/a \(RUN-UNWRITABLE\)/)
  assert.equal(readFileSync(runFile(d), 'utf8'), before)
})

test('weeklyPace is saved, kept when left out, and a value that is not a boolean is refused', () => {
  const d = dir()
  const first = saveRun(d, [project()])
  assert.ok(!('refused' in first))
  assert.ok(!('weeklyPace' in first))
  const off = saveRun(d, [project()], undefined, false)
  assert.ok(!('refused' in off))
  assert.equal(off.weeklyPace, false)
  // Left out, the saved choice stays, and so does the budget.
  const kept = saveRun(d, [project()], 5000)
  assert.ok(!('refused' in kept))
  assert.equal(kept.weeklyPace, false)
  assert.equal((readRun(d) as { weeklyPace?: boolean }).weeklyPace, false)
  const on = saveRun(d, [project()], undefined, true)
  assert.ok(!('refused' in on))
  assert.equal(on.weeklyPace, true)
  assert.equal(paceLine(true), 'Weekly pace hold: on.')
  assert.equal(paceLine(undefined), 'Weekly pace hold: on.')
  assert.equal(paceLine(false), 'Weekly pace hold: off (the user turned it off).')
  assert.equal(paceLine(true, { usedPct: 1, allowedPct: 2, daysLeft: 3, line: 'LINE' }), 'Weekly pace hold: on. LINE')
  assert.equal(paceLine(true, { na: 'n/a (X): why' }), 'Weekly pace hold: on, but n/a (X): why')
  assert.equal(paceLine(false, { na: 'n/a (X): why' }), 'Weekly pace hold: off (the user turned it off).')
  const bad = saveRun(d, [project()], undefined, 'no' as unknown as boolean)
  assert.ok('refused' in bad)
  assert.equal((readRun(d) as { weeklyPace?: boolean }).weeklyPace, true)
  writeFileSync(runFile(d), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), projects: [project()], weeklyPace: 'no' }))
  assert.match(readRun(d) as string, /^n\/a \(RUN-INVALID\).*weeklyPace/)
})
