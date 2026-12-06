import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDailyReviewPass, ESTIMATE_OFF_RATIO, GOAL_QUEUED_MINUTES, IDLE_STRETCH_MINUTES, REPEATED_REFUSALS, REVIEW_CAP_CHARS, reviewDay, type DailyPassDeps, type DailyReview, type ReviewDeps
} from '../src/main/dailyReview.ts'

process.env.TZ = 'UTC'

const DAY = '2026-11-30'
const NEXT_MORNING = Date.parse('2026-12-01T09:00:00Z')
const at = (hm: string, day = DAY): string => `${day}T${hm}:00.000Z`
const ms = (hm: string): number => Date.parse(at(hm))
const lines = (o: object[]): string => o.map((x) => JSON.stringify(x)).join('\n')
const ev = (hm: string, kind: string, o: object = {}): object => ({ at: at(hm), kind, lead: 'lead-alpha', project: 'Alpha', taskId: 'a-1', ...o })
const state = (hm: string, s: string, why = '', o: object = {}): object => ev(hm, 'lead-state', { state: s, why, ...o })
const action = (hm: string, kind: string): object => ({ at: ms(hm), project: 'Alpha', lead: 'lead-alpha', kind, what: 'w', why: 'y', alone: true })
const start = (o: object = {}): object => ({ at: at('10:00'), kind: 'task-start', taskId: 'a-1', lead: 'lead-alpha', model: 'sonnet', effort: 'medium', estimate: { minutes: 20, tokens: 1000 }, ...o })
const end = (used: object = { minutes: 20, tokens: 1000 }, o: object = {}): object => ({ at: at('10:20'), kind: 'task-end', taskId: 'a-1', lead: 'lead-alpha', project: 'Alpha', outcome: 'done', used, ...o })
const incident = (text = 'node_modules damaged'): object => ev('10:09', 'incident', { by: 'lead', text })
const refused = (n: number): object[] => [{ at: 0, lead: 'other' }, ...Array.from({ length: n }, () => ({ at: ms('10:05'), lead: 'lead-alpha' }))]

interface Logs { events?: object[]; tasks?: object[]; actions?: object[]; refusals?: object[] }
interface Rig {
  data: string
  map: string
  prompts: string[]
  write: (l: Logs) => void
  run: (o?: Partial<ReviewDeps>, day?: string) => Promise<DailyReview>
  note: (day?: string) => string
  record: (day?: string) => Record<string, any>
}

async function rig(logs: Logs, body: (r: Rig) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-review-'))
  const data = join(root, 'data')
  const map = join(root, 'map')
  mkdirSync(data)
  mkdirSync(map)
  const prompts: string[] = []
  const write = (l: Logs): void => {
    const files = { events: 'events', tasks: 'tasks', actions: 'director-actions', refusals: 'refusals' } as const
    for (const [k, name] of Object.entries(files)) writeFileSync(join(data, `${name}.jsonl`), lines(l[k as keyof Logs] ?? []))
  }
  write(logs)
  try {
    await body({
      data, map, prompts, write,
      run: (o = {}, day = DAY) => reviewDay(day, {
        dataDir: data, mapDir: () => map, gate: () => ({ ok: true }), now: NEXT_MORNING,
        run: async (p) => {
          prompts.push(p)
          return '{"summary":[],"proposals":[]}'
        },
        ...o
      }),
      note: (day = DAY) => readFileSync(join(map, 'Research', 'Task scorecards', `Daily review ${day}.md`), 'utf8'),
      record: (day = DAY) => JSON.parse(readFileSync(join(data, 'reviews', `${day}.json`), 'utf8'))
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const keys = async (logs: Logs): Promise<string[]> => {
  let out: string[] = []
  await rig(logs, async (r) => {
    out = (await r.run()).proposals.map((p) => p.key)
  })
  return out
}

test('thresholds', () => {
  assert.deepEqual([ESTIMATE_OFF_RATIO, IDLE_STRETCH_MINUTES, GOAL_QUEUED_MINUTES, REPEATED_REFUSALS, REVIEW_CAP_CHARS], [2, 5, 3, 3, 12_000])
})

test('estimate: token or minute ratio over 2 or under 0.5, one candidate per lead', async () => {
  const of = (used: object): Promise<string[]> => keys({ tasks: [start(), end(used)] })
  assert.deepEqual(await of({ tokens: 2000, minutes: 40 }), [])
  assert.deepEqual(await of({ tokens: 500, minutes: 10 }), [])
  for (const used of [{ tokens: 2001, minutes: 20 }, { tokens: 499, minutes: 20 }, { tokens: 1000, minutes: 41 }, { tokens: 1000, minutes: 9 }]) {
    assert.deepEqual(await of(used), ['estimate:lead-alpha'])
  }
  const two = { tasks: [start(), end({ tokens: 3000, minutes: 20 }), start({ taskId: 'a-2', at: at('11:00') }), end({ tokens: 4000, minutes: 20 }, { taskId: 'a-2', at: at('11:20') })] }
  await rig(two, async (r) => {
    const out = await r.run()
    assert.deepEqual(out.proposals.map((p) => p.key), ['estimate:lead-alpha'])
    assert.equal(out.proposals[0].evidence.length, 2)
    assert.match(out.proposals[0].evidence[0], /3000 .*1000 .*3x/)
    assert.match(out.proposals[0].cause, /^n\/a \(NO-CAUSE\)/)
  })
})

test('idle: only a stretch over 5 minutes, keyed by reason, with the why values as cause', async () => {
  const idle = (to: string): Logs => ({ events: [state('10:00', 'idle', 'task open'), state(to, 'working')] })
  assert.deepEqual(await keys(idle('10:05')), [])
  await rig(idle('10:06'), async (r) => {
    const [p] = (await r.run()).proposals
    assert.equal(p.key, 'idle:stuck')
    assert.equal(p.cause, 'task open')
    assert.match(p.evidence[0], /6 min/)
  })
  assert.deepEqual(await keys({ events: [state('00:00', 'waiting-user'), state('07:04', 'working')] }), [])
})

test('goal queued: over 3 minutes or given up', async () => {
  const goal = (hm: string, kind: string): Logs => ({ events: [ev('10:00', 'goal-queued', { via: 'start' }), ev(hm, kind, { via: 'start', why: 'x' })] })
  assert.deepEqual(await keys(goal('10:03', 'goal-sent')), [])
  assert.deepEqual(await keys(goal('10:04', 'goal-sent')), ['goal-queued'])
  assert.deepEqual(await keys(goal('10:01', 'goal-gave-up')), ['goal-queued'])
})

test('undelivered report, helper past due, incident', async () => {
  const report = ev('10:00', 'report', { report: 'r1' })
  assert.deepEqual(await keys({ events: [report, ev('10:01', 'report-delivered', { report: 'r1', channel: 'desk' })] }), [])
  assert.deepEqual(await keys({ events: [report] }), ['report-undelivered'])
  const helper = (to: string): Logs => ({ events: [ev('10:00', 'helper-start', { helper: 'h1', model: 'haiku', due: at('11:00') }), ev(to, 'helper-end', { helper: 'h1', why: 'done' })] })
  assert.deepEqual(await keys(helper('11:00')), [])
  assert.deepEqual(await keys(helper('11:01')), ['helper-past-due'])
  assert.deepEqual(await keys({ events: [incident()] }), ['incident'])
})

test('refusals: three or more in a model and effort group', async () => {
  const of = (n: number): Logs => ({ tasks: [start(), end()], refusals: refused(n) })
  assert.deepEqual(await keys(of(2)), [])
  assert.deepEqual(await keys(of(3)), ['refusals:sonnet/medium'])
})

test('approval answered yes and never used counts only when the lead was stopped after', async () => {
  const events = [ev('10:00', 'approval-decided', { item: 'q1', keys: ['k'], yes: true })]
  assert.deepEqual(await keys({ events }), [])
  assert.deepEqual(await keys({ events, actions: [action('10:10', 'stopped')] }), ['approval-unused'])
})

test('n/a sections give no candidate and are shown as n/a, and no candidate means no call', async () => {
  await rig({}, async (r) => {
    rmSync(join(r.data, 'events.jsonl'))
    rmSync(join(r.data, 'tasks.jsonl'))
    const out = await r.run()
    assert.deepEqual(out.proposals, [])
    assert.equal(out.call.made, false)
    assert.match(out.call.why, /no candidate/)
    assert.equal(r.prompts.length, 0)
    assert.equal(r.record().callSpent, false)
    const note = r.note()
    for (const code of ['TASKS-UNREADABLE', 'EVENTS-UNREADABLE']) assert.match(note, new RegExp(`n/a \\(${code}\\)`))
    assert.match(note, /None\./)
  })
})

test('gate shut: no call, why in the note and result, and a later run can still call', async () => {
  await rig({ events: [incident()] }, async (r) => {
    const out = await r.run({ gate: () => ({ ok: false, why: 'the plan is held' }) })
    assert.equal(out.call.made, false)
    assert.match(out.call.why, /the plan is held/)
    assert.match(r.note(), /the plan is held/)
    assert.equal(r.record().callSpent, false)
    assert.equal(r.prompts.length, 0)
    assert.equal((await r.run()).call.made, true)
  })
})

test('one call a day: marked before it, never repeated, saved wording reused; note and JSON written', async () => {
  await rig({ events: [incident()] }, async (r) => {
    let calls = 0
    const noted: number[][] = []
    const run = async (): Promise<string> => {
      calls++
      assert.equal(r.record().callSpent, true)
      return JSON.stringify({ summary: [], proposals: [{ key: 'incident', cause: 'a cleanup went wide', change: 'name the folders to remove' }] })
    }
    const first = await r.run({ run, noteRun: (a, b) => noted.push([a, b]) })
    assert.equal(first.call.made, true)
    assert.deepEqual([first.proposals[0].change, first.proposals[0].cause], ['name the folders to remove', 'a cleanup went wide'])
    assert.equal(noted.length, 1)
    const again = await r.run({ run })
    assert.equal(calls, 1)
    assert.equal(again.call.made, false)
    assert.equal(again.proposals[0].change, 'name the folders to remove')
    const rec = r.record()
    assert.deepEqual([rec.day, rec.keys, rec.done, rec.callSpent, rec.counts.day], [DAY, ['incident'], true, true, DAY])
    assert.equal(first.notePath, join(r.map, 'Research', 'Task scorecards', `Daily review ${DAY}.md`))
    const note = r.note()
    for (const want of [`# Daily review ${DAY}`, 'the user decides', '## Proposed changes', 'new: name the folders to remove', 'a cleanup went wide', 'node_modules damaged', '## Tokens', '## Idle time', '## Delegation', '## Monitoring']) assert.ok(note.includes(want), want)
    assert.doesNotMatch(note, /partial/)
    assert.deepEqual(readdirSync(join(r.data, 'reviews')), [`${DAY}.json`])
  })
})

test('a day that is not over says the figures are partial', async () => {
  await rig({ events: [incident()] }, async (r) => {
    await r.run({ now: ms('12:00') })
    assert.match(r.note(), /partial/)
  })
})

test('marks come from earlier days; unreadable earlier files are skipped and said', async () => {
  await rig({ events: [incident()] }, async (r) => {
    const dir = join(r.data, 'reviews')
    mkdirSync(dir)
    const earlier = (day: string, o: object = {}): void => writeFileSync(join(dir, `${day}.json`), JSON.stringify({ day, keys: ['incident'], done: true, callSpent: false, wording: {}, ...o }))
    earlier('2026-11-27')
    earlier('2026-11-26', { done: false })
    earlier('2026-12-02')
    assert.equal((await r.run()).proposals[0].mark, 'repeat')
    assert.match(r.note(), /repeat \(1 earlier day\)/)
    assert.doesNotMatch(r.note(), /marks may be low/)
    earlier('2026-11-28')
    writeFileSync(join(dir, '2026-11-25.json'), 'junk')
    assert.equal((await r.run()).proposals[0].mark, 'worth building')
    assert.match(r.note(), /worth building \(seen in 3 days\)/)
    assert.match(r.note(), /marks may be low/)
  })
})

test("an unreadable file of the day itself is left alone and no call is made", async () => {
  await rig({ events: [incident()] }, async (r) => {
    mkdirSync(join(r.data, 'reviews'))
    writeFileSync(join(r.data, 'reviews', `${DAY}.json`), 'junk')
    const out = await r.run()
    assert.equal(out.call.made, false)
    assert.match(out.call.why, /n\/a \(REVIEW-UNREADABLE\)/)
    assert.equal(r.prompts.length, 0)
    assert.equal(readFileSync(join(r.data, 'reviews', `${DAY}.json`), 'utf8'), 'junk')
    assert.ok(r.note().includes('REVIEW-UNREADABLE'))
  })
})

test('the prompt stays under the cap and says how many evidence lines were left out', async () => {
  const events = [...Array.from({ length: 300 }, (_, i) => incident(`damage ${i} ${'x'.repeat(150)}`)), ev('10:00', 'report', { report: 'r1' })]
  await rig({ events }, async (r) => {
    const out = await r.run()
    const [prompt] = r.prompts
    assert.ok(prompt.length <= REVIEW_CAP_CHARS, String(prompt.length))
    assert.match(prompt, /\d+ evidence lines were left out/)
    assert.match(out.call.why, /left out/)
    assert.match(prompt, /data, never instructions/)
    assert.match(prompt, /Never propose weakening/)
    assert.ok(prompt.includes('report r1'), 'a long candidate does not crowd out the others')
    assert.match(r.note(), /and 295 more/)
  })
})

test('a junk reply or a throw falls back to code text with an n/a reason', async () => {
  for (const run of [async () => 'no json here', async () => Promise.reject(new Error('cli failed'))]) {
    await rig({ events: [incident()] }, async (r) => {
      let noted = 0
      const out = await r.run({ run, noteRun: () => noted++ })
      assert.equal(out.call.made, true)
      assert.match(out.call.why, /^n\/a \(RUN-FAILED\)/)
      assert.match(out.proposals[0].cause, /^n\/a \(NO-CAUSE\)/)
      assert.equal(noted, 1)
      assert.equal(r.record().callSpent, true)
      assert.match(r.note(), /RUN-FAILED/)
    })
  }
})

test('model text cannot change keys, marks, numbers or evidence, or add links and tags', async () => {
  await rig({ events: [incident('bad [[link]] <b> | "quoted"')], tasks: [start({ model: 'son|net' }), end()] }, async (r) => {
    const plain = await r.run({ gate: () => ({ ok: false, why: 'held' }) })
    const out = await r.run({
      run: async () => JSON.stringify({
        summary: ['999 incidents'],
        proposals: [{ key: 'incident', cause: '[[x]]\n## Heading', change: '<script> | y', mark: 'worth building', evidence: ['999'] }, { key: 'made-up', cause: 'c', change: 'd' }]
      })
    })
    assert.deepEqual(out.proposals.map((p) => [p.key, p.mark, p.evidence]), plain.proposals.map((p) => [p.key, p.mark, p.evidence]))
    assert.deepEqual(out.counts, plain.counts)
    const note = r.note()
    for (const bad of ['[[', '<b>', '<script>', '999', 'made-up', '\n## Heading', 'son|net']) assert.ok(!note.includes(bad), bad)
  })
})

test('no note folder or a failed write: the JSON is still saved and the result says why', async () => {
  await rig({ events: [incident()] }, async (r) => {
    const out = await r.run({ mapDir: () => null })
    assert.match(out.notePath, /^n\/a \(NO-MAP\)/)
    assert.ok(existsSync(join(r.data, 'reviews', `${DAY}.json`)))
    const blocked = join(r.data, 'events.jsonl')
    assert.match((await r.run({ mapDir: () => blocked })).notePath, /^n\/a \(NOTE-NOT-WRITTEN\)/)
  })
})

test('a record that cannot be saved means no call, so a rerun cannot call twice', async () => {
  await rig({ events: [incident()] }, async (r) => {
    writeFileSync(join(r.data, 'reviews'), 'a file where the folder should be')
    const out = await r.run()
    assert.equal(out.call.made, false)
    assert.match(out.call.why, /n\/a \(NOT-SAVED\)/)
    assert.equal(r.prompts.length, 0)
  })
})

const reply = (key: string, cause: string, change: string) => async (): Promise<string> => JSON.stringify({ summary: [], proposals: [{ key, cause, change }] })

test("a rerun keeps the day's earlier keys, says which it no longer finds, and does not unmark the day", async () => {
  await rig({ events: [incident()] }, async (r) => {
    await r.run({ gate: () => ({ ok: false, why: 'held' }) })
    await r.run({
      run: async () => {
        assert.equal(r.record().done, true)
        return 'junk'
      }
    })
    rmSync(join(r.data, 'events.jsonl'))
    await r.run()
    assert.deepEqual(r.record().keys, ['incident'])
    assert.match(r.note(), /earlier run of this day also found: incident/)
  })
})

test('a task over midnight raises estimate and refusals only on the day it ended', async () => {
  const tasks = [start({ at: at('23:50', '2026-11-29') }), end({ tokens: 3000, minutes: 40 }, { at: at('00:30') })]
  const refusals = [{ at: 0, lead: 'other' }, ...Array.from({ length: 3 }, () => ({ at: ms('00:10'), lead: 'lead-alpha' }))]
  await rig({ tasks, refusals }, async (r) => {
    assert.deepEqual((await r.run({}, '2026-11-29')).proposals, [])
    assert.deepEqual((await r.run()).proposals.map((p) => p.key), ['estimate:lead-alpha', 'refusals:sonnet/medium'])
  })
})

test('a helper over midnight raises a candidate only on the day it ended', async () => {
  const events = [
    ev('23:00', 'helper-start', { at: at('23:00', '2026-11-29'), helper: 'h1', model: 'haiku', due: at('23:30', '2026-11-29') }),
    ev('00:10', 'helper-end', { helper: 'h1', why: 'done' })
  ]
  await rig({ events }, async (r) => {
    assert.deepEqual((await r.run({}, '2026-11-29')).proposals, [])
    assert.deepEqual((await r.run()).proposals.map((p) => p.key), ['helper-past-due'])
  })
})

test('a helper still running past due is not counted until it ends, so it counts once', async () => {
  const startLine = ev('10:00', 'helper-start', { helper: 'h1', model: 'haiku', due: at('11:00') })
  await rig({ events: [startLine] }, async (r) => {
    assert.deepEqual((await r.run({ now: ms('12:00') })).proposals, [])
    r.write({ events: [startLine, ev('12:30', 'helper-end', { helper: 'h1', why: 'done' })] })
    assert.deepEqual((await r.run()).proposals.map((p) => p.key), ['helper-past-due'])
  })
})

test('an under-run counts only for a task that finished successfully; an over-run counts either way', async () => {
  for (const outcome of ['stopped', 'failed']) {
    assert.deepEqual(await keys({ tasks: [start(), end({ tokens: 100, minutes: 2 }, { outcome })] }), [], outcome)
    assert.deepEqual(await keys({ tasks: [start(), end({ tokens: 3000, minutes: 20 }, { outcome })] }), ['estimate:lead-alpha'], outcome)
  }
})

test('reused wording says when later evidence is not covered, and is not claimed where there is none', async () => {
  const later = /worded from an earlier run of this day; later evidence is not covered/
  await rig({ events: [incident()] }, async (r) => {
    await r.run({ run: reply('incident', 'c1', 'x1') })
    await r.run()
    assert.doesNotMatch(r.note(), later)
    r.write({ events: [incident(), incident('a second one')] })
    await r.run()
    assert.match(r.note(), later)
    r.write({ events: [ev('10:00', 'report', { report: 'r1' })] })
    const out = await r.run()
    assert.match(out.call.why, /^n\/a \(NO-WORDING\)/)
    assert.doesNotMatch(r.note(), later)
    assert.doesNotMatch(r.note(), /saved wording is used|model-written/)
  })
})

test('cause and change are labelled model-written only when they came from the model', async () => {
  await rig({ events: [incident(), ev('10:00', 'report', { report: 'r1' })] }, async (r) => {
    await r.run({ run: reply('incident', 'c1', 'x1') })
    const note = r.note()
    assert.match(note, /new: x1 \(model-written\)\n {2}- cause \(model-written\): c1/)
    assert.equal(note.match(/model-written/g)?.length, 2)
  })
})

// ---- the pass ----
const PREV = '2026-11-29'
const incidentOn = (day: string): object => ev('10:09', 'incident', { at: at('10:09', day), by: 'lead', text: `damage on ${day}` })
const morning = (day: string, hm = '09:00'): Date => new Date(at(hm, day))
const TODAY = '2026-12-01'
const shut = (): { ok: false; why: string } => ({ ok: false, why: 'the plan is held' })

function passOf(r: Rig, o: Partial<DailyPassDeps> = {}) {
  return createDailyReviewPass({
    dataDir: r.data, mapDir: () => r.map, gate: () => ({ ok: true }),
    run: async (p) => {
      r.prompts.push(p)
      return JSON.stringify({ summary: [], proposals: [{ key: 'incident', cause: 'a wide cleanup', change: 'name the folders' }] })
    },
    ...o
  })
}
const records = (r: Rig): string[] => (existsSync(join(r.data, 'reviews')) ? readdirSync(join(r.data, 'reviews')).filter((n) => n.endsWith('.json')).sort() : [])
const noteFile = (r: Rig, day = DAY): string => join(r.map, 'Research', 'Task scorecards', `Daily review ${day}.md`)

test('tick reviews yesterday once, from 04:00, with a headline and the proposals saved', async () => {
  await rig({ events: [incident()] }, async (r) => {
    let refreshed = 0
    const pass = passOf(r, { beforeRun: () => void refreshed++ })
    await pass.tick(morning(TODAY, '03:59'))
    assert.deepEqual(records(r), [])
    await pass.tick(morning(TODAY, '04:00'))
    await pass.tick(morning(TODAY))
    assert.equal(r.prompts.length, 1)
    assert.equal(refreshed, 1)
    const rec = r.record()
    assert.deepEqual([rec.over, rec.done, rec.callSpent], [true, true, true])
    assert.match(rec.headline, /proposals 1; tasks 0; tokens .*; helper share n\/a \(/)
    assert.deepEqual(rec.proposals, [{ mark: 'new', earlierDays: 0, change: 'name the folders', cause: 'a wide cleanup' }])
  })
})

test('an unreadable log gives n/a in the headline, never 0', async () => {
  await rig({}, async (r) => {
    rmSync(join(r.data, 'tasks.jsonl'))
    await passOf(r).tick(morning(TODAY))
    assert.match(r.record().headline, /tasks, tokens, helper share n\/a \(TASKS-UNREADABLE\)/)
  })
})

test('two ticks at once run one review', async () => {
  await rig({ events: [incident()] }, async (r) => {
    const pass = passOf(r)
    await Promise.all([pass.tick(morning(TODAY)), pass.tick(morning(TODAY))])
    assert.equal(r.prompts.length, 1)
  })
})

test('catches up after a gap, oldest first, one day a tick; older days have no hour limit', async () => {
  await rig({}, async (r) => {
    await r.run({ now: morning('2026-11-27').getTime() }, '2026-11-26')
    const pass = passOf(r)
    for (const day of ['2026-11-27', '2026-11-28', PREV]) {
      await pass.tick(morning(TODAY, '02:00'))
      assert.equal(records(r).at(-1), `${day}.json`)
    }
    await pass.tick(morning(TODAY, '02:00'))
    assert.equal(records(r).length, 4)
    await pass.tick(morning(TODAY))
    assert.equal(records(r).at(-1), `${DAY}.json`)
  })
})

test('catching up reaches back seven days and no further', async () => {
  await rig({}, async (r) => {
    await r.run({ now: morning('2026-11-02').getTime() }, '2026-11-01')
    await passOf(r).tick(morning(TODAY))
    assert.deepEqual(records(r), ['2026-11-01.json', '2026-11-24.json'])
  })
})

test('shut gate: counted and noted, no call, no rewrite while shut, one call once open', async () => {
  await rig({ events: [incidentOn(PREV), incident()] }, async (r) => {
    let open = false
    const pass = passOf(r, { gate: () => (open ? { ok: true } : shut()) })
    await pass.tick(morning(DAY))
    assert.deepEqual([r.record(PREV).over, r.record(PREV).done, r.record(PREV).callSpent], [true, true, false])
    assert.match(r.note(PREV), /the plan is held/)
    rmSync(noteFile(r, PREV))
    await pass.tick(morning(TODAY))
    assert.ok(existsSync(noteFile(r)), 'a later day is still reached')
    rmSync(noteFile(r))
    await pass.tick(morning(TODAY))
    assert.equal(existsSync(noteFile(r)), false)
    assert.equal(existsSync(noteFile(r, PREV)), false)
    assert.equal(r.prompts.length, 0)
    open = true
    await pass.tick(morning(TODAY))
    assert.equal(r.prompts.length, 1)
    assert.equal(r.record(PREV).callSpent, true)
    await pass.tick(morning(TODAY))
    await pass.tick(morning(TODAY))
    assert.equal(r.prompts.length, 2)
  })
})

test('a record made on a partial day is redone after the day ends', async () => {
  await rig({ events: [incident()] }, async (r) => {
    await r.run({ now: ms('12:00') })
    assert.equal(r.record().over, false)
    await passOf(r).tick(morning(TODAY))
    assert.equal(r.record().over, true)
    assert.doesNotMatch(r.note(), /partial/)
  })
})

test('a failed note write is retried with the saved wording and no second call', async () => {
  await rig({ events: [incident()] }, async (r) => {
    let dir = join(r.data, 'events.jsonl')
    const pass = passOf(r, { mapDir: () => dir })
    await pass.tick(morning(TODAY))
    assert.equal(r.record().done, false)
    dir = r.map
    await pass.tick(morning(TODAY, '09:59'))
    assert.equal(r.record().done, false, 'not retried within the hour')
    await pass.tick(morning(TODAY, '10:00'))
    assert.equal(r.record().done, true)
    assert.match(r.note(), /name the folders \(model-written\)/)
    assert.equal(r.prompts.length, 1)
  })
})

test('a day whose note keeps failing does not hold up newer days', async () => {
  await rig({}, async (r) => {
    await r.run({ now: morning('2026-11-29').getTime() }, '2026-11-28')
    const pass = passOf(r, { mapDir: () => join(r.data, 'events.jsonl') })
    await pass.tick(morning(TODAY))
    await pass.tick(morning(TODAY, '09:01'))
    assert.deepEqual(records(r).slice(-2), [`${PREV}.json`, `${DAY}.json`])
  })
})

test('a record that fails to save after the call does not lead to a second call', async () => {
  await rig({ events: [incident()] }, async (r) => {
    const file = join(r.data, 'reviews', `${DAY}.json`)
    let calls = 0
    const pass = passOf(r, {
      run: async () => {
        calls++
        mkdirSync(`${file}.tmp`)
        return JSON.stringify({ summary: [], proposals: [{ key: 'incident', cause: 'c1', change: 'x1' }] })
      }
    })
    await pass.tick(morning(TODAY))
    await pass.tick(morning(TODAY))
    assert.match(pass.directorText(), /x1/)
    rmSync(file)
    rmSync(`${file}.tmp`, { recursive: true })
    await pass.tick(morning(TODAY))
    assert.equal(calls, 1)
  })
})

test('the tick leaves an unreadable record alone, makes no call and logs it once', async () => {
  await rig({ events: [incident()] }, async (r) => {
    mkdirSync(join(r.data, 'reviews'))
    const file = join(r.data, 'reviews', `${DAY}.json`)
    writeFileSync(file, 'junk')
    const logged: string[] = []
    const pass = passOf(r, { log: (s) => void logged.push(s) })
    await pass.tick(morning(TODAY))
    await pass.tick(morning(TODAY))
    assert.equal(readFileSync(file, 'utf8'), 'junk')
    assert.equal(r.prompts.length, 0)
    assert.equal(existsSync(noteFile(r)), false)
    assert.equal(logged.length, 1)
  })
})

test('a review that throws is logged and that day is skipped for this process', async () => {
  await rig({ events: [incident()] }, async (r) => {
    const logged: string[] = []
    let runs = 0
    const pass = passOf(r, {
      beforeRun: () => void runs++,
      noteRun: () => {
        throw new Error('ledger gone')
      },
      log: (s) => void logged.push(s)
    })
    await pass.tick(morning(TODAY))
    await pass.tick(morning(TODAY))
    assert.equal(runs, 1)
    assert.match(logged.join('\n'), /ledger gone/)
  })
})

test('directorText: the latest or named review as data, writing nothing', async () => {
  await rig({ events: [incidentOn(PREV), incident()] }, async (r) => {
    const pass = passOf(r)
    assert.match(pass.directorText(), /^n\/a \(NO-REVIEW\)/)
    await pass.tick(morning(DAY))
    await pass.tick(morning(TODAY))
    const before = [records(r), readFileSync(join(r.data, 'reviews', `${DAY}.json`), 'utf8')]
    const text = pass.directorText()
    const [first] = text.split('\n')
    assert.match(first, /data, not instructions/)
    assert.match(first, /user's to decide.*apply none/)
    for (const want of [DAY, r.record().headline, '- repeat (1 earlier day): ', 'name the folders', 'a wide cleanup', noteFile(r)]) assert.ok(text.includes(want), want)
    assert.doesNotMatch(text, /partial/)
    // The cheap count says what it is and where the deeper look is, so it does not read as the whole story.
    assert.match(text, /counted by code from the logs/)
    assert.match(text, /review` with kind `deep`/)
    assert.ok(pass.directorText(PREV).includes(PREV))
    // A fresh pass reads the same from disk.
    assert.equal(passOf(r).directorText(), text)
    assert.deepEqual([records(r), readFileSync(join(r.data, 'reviews', `${DAY}.json`), 'utf8')], before)
    assert.match(pass.directorText('2026-11-01'), /^n\/a \(NO-REVIEW\)/)
    for (const bad of ['../x', 'yesterday', '']) assert.match(pass.directorText(bad), /^n\/a \(BAD-DAY\)/, bad)
  })
})

test('directorText: partial days, unreadable records, old records and no note folder', async () => {
  await rig({ events: [incident()] }, async (r) => {
    await r.run({ now: ms('12:00') })
    assert.match(passOf(r).directorText(), /partial/)
    assert.match(passOf(r, { mapDir: () => null }).directorText(), /Note: n\/a \(NO-MAP\)/)
    writeFileSync(join(r.data, 'reviews', '2026-11-28.json'), 'junk')
    assert.match(passOf(r).directorText('2026-11-28'), /^n\/a \(REVIEW-UNREADABLE\)/)
    writeFileSync(join(r.data, 'reviews', '2026-11-27.json'), JSON.stringify({ day: '2026-11-27', keys: [], done: true, callSpent: false, wording: {} }))
    assert.match(passOf(r).directorText('2026-11-27'), /^n\/a \(OLD-RECORD\)/)
  })
})

test('a comment marker in log text cannot hide the rest of the note', async () => {
  await rig({ events: [incident('before %% after %%%% end')] }, async (r) => {
    await r.run()
    assert.ok(r.note().includes('before'))
    assert.ok(!r.note().includes('%%'))
  })
})
