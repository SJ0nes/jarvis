import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTopicClock, createWaker, directorFree, finishedLine, KEEP_WARM_TEXT, leadEvent } from '../src/main/wake.ts'
import type { PaneStatus } from '../src/shared/types.ts'

function rig(start = 0) {
  let t = start
  let status: PaneStatus | null = 'idle'
  const sent: string[] = []
  const w = createWaker(
    { send: async (s) => (sent.push(s), true), directorStatus: () => status, now: () => t, hour: () => 12 },
    { settleMs: 3000, keepWarmMs: 50 * 60_000 }
  )
  return { w, sent, at: (ms: number) => (t = ms), set: (s: PaneStatus | null) => (status = s) }
}

test('a burst of events goes to the Director as one message once it settles', async () => {
  const r = rig()
  r.w.event('A is waiting')
  r.at(1000)
  r.w.event('B finished')
  r.at(2000)
  assert.equal(await r.w.tick(), null)
  r.at(4100)
  assert.equal(await r.w.tick(), '[Jarvis events] A is waiting | B finished')
  assert.deepEqual(r.w.pending(), [])
})

test('pending() lists the queued lines, normalised, and not what was sent', async () => {
  const r = rig()
  r.set('working')
  r.w.event('  A   is\nwaiting ')
  r.w.event('B finished')
  assert.deepEqual(r.w.pending(), ['A is waiting', 'B finished'])
  r.set('idle')
  r.at(10_000)
  await r.w.tick()
  assert.deepEqual(r.w.pending(), [])
})

test('events wait while the Director is working', async () => {
  const r = rig()
  r.set('working')
  r.w.event('A is waiting')
  r.at(10_000)
  assert.equal(await r.w.tick(), null)
  r.set('done')
  assert.match((await r.w.tick()) ?? '', /A is waiting/)
})

test('keep-warm after 50 quiet minutes in active hours, not before and not at night', async () => {
  const r = rig()
  r.at(49 * 60_000)
  assert.equal(await r.w.tick(), null)
  r.at(50 * 60_000)
  assert.equal(await r.w.tick(), KEEP_WARM_TEXT)
  let t = 0
  const night = createWaker({ send: async () => true, directorStatus: () => 'idle', now: () => t, hour: () => 2 })
  t = 60 * 60_000
  assert.equal(await night.tick(), null)
})

test('only needs and done reach the Director', () => {
  assert.match(leadEvent('Recipe app', 'l1', 'needs', 'Serving size?') ?? '', /Recipe app \(l1\) is waiting: Serving size\?/)
  assert.equal(leadEvent('Recipe app', 'l1', 'done'), null)
  assert.equal(leadEvent('Recipe app', 'l1', 'working'), null)
})

test('news while the user is on a topic: other projects held, actionable news quiet, urgent and same-project through', async () => {
  const { routeNews } = await import('../src/main/wake.ts')
  assert.equal(routeNews(null, 'Shop', 'info'), 'pass')
  assert.equal(routeNews('Shop', 'Shop', 'info'), 'pass')
  assert.equal(routeNews('Shop', 'Blog', 'info'), 'hold')
  assert.equal(routeNews('Shop', 'Blog', 'act'), 'quiet')
  assert.equal(routeNews('Shop', 'Blog', 'urgent'), 'pass')
})

test('news a task asked to hear about is delivered off topic, never held or quiet', async () => {
  const { routeNews } = await import('../src/main/wake.ts')
  assert.equal(routeNews('Shop', 'Blog', 'act', true), 'deliver')
  assert.equal(routeNews('Shop', 'Blog', 'info', true), 'deliver')
  assert.equal(routeNews('Shop', 'Blog', 'urgent', true), 'pass')
  assert.equal(routeNews('Shop', 'Shop', 'act', true), 'pass')
  assert.equal(routeNews(null, 'Blog', 'info', true), 'pass')
  assert.equal(routeNews('Shop', 'Blog', 'info', false), 'hold')
  assert.equal(routeNews('Shop', 'Blog', 'act', false), 'quiet')
})

test('a batch with an urgent line is sent urgent, one without is not, and keep-warm never is', async () => {
  let t = 0
  const flags: (boolean | undefined)[] = []
  const w = createWaker(
    { send: async (_s, urgent) => (flags.push(urgent), true), directorStatus: () => 'idle', now: () => t, hour: () => 12 },
    { settleMs: 3000, keepWarmMs: 50 * 60_000 }
  )
  w.event('A finished')
  w.event('B needs you now', true)
  t = 4000
  await w.tick()
  w.event('C finished')
  t = 8000
  await w.tick()
  t = 8000 + 51 * 60_000
  await w.tick()
  assert.deepEqual(flags, [true, false, false])
})

const closed = (outcome: string, more: { project?: string; topic?: string | null } = {}) =>
  finishedLine({ project: 'Blog', topic: 'Shop', end: { outcome }, ...more })
const exited = (more: { taskOpen?: boolean; news?: 'info' | 'act' | 'urgent' | null; failReason?: string } = {}, topic: string | null = 'Shop') =>
  finishedLine({ project: 'Blog', topic, end: { taskOpen: true, news: 'info', ...more } })

test('a lead finishing on another project, or with no topic, gets one line; on the topic it gets none', () => {
  assert.equal(closed('done'), 'The Blog lead has finished.')
  assert.equal(closed('done', { topic: null }), 'The Blog lead has finished.')
  assert.equal(closed('done', { topic: 'Blog' }), null)
})

test('the line never points at the inbox', () => {
  assert.doesNotMatch(closed('done') ?? '', /report|inbox/)
})

test('a failed task is said as failed, a stopped one is not said', () => {
  assert.equal(closed('failed'), "The Blog lead's task failed.")
  assert.equal(closed('stopped'), null)
})

test('a session ending is said only with its task still open, and not when something else says it', () => {
  assert.equal(exited(), 'The Blog lead has ended.')
  assert.equal(exited({ news: 'act' }, null), 'The Blog lead has ended.')
  assert.equal(exited({}, 'Blog'), null)
  assert.equal(exited({ taskOpen: false }), null)
  assert.equal(exited({ news: 'urgent' }), null)
  assert.equal(exited({ news: null, failReason: 'trust' }), null)
  assert.equal(exited({ failReason: 'trust' }), null)
})

test('a topic lapses after 10 minutes with nothing from the user, counted from the last touch', () => {
  let t = 1000
  const clock = createTopicClock(() => t)
  t += 9 * 60_000
  assert.equal(clock.lapsed(), false)
  clock.touch()
  t += 10 * 60_000 - 1
  assert.equal(clock.lapsed(), false)
  t += 1
  assert.equal(clock.lapsed(), true)
})

const mapped = ['Jarvis', 'Shop', 'Blog']
const tag = async (text: string, topic: string | null = 'Blog') => (await import('../src/main/wake.ts')).messageTag(text, mapped, topic)

test('a message is tagged with the one project it names, over the topic', async () => {
  assert.equal(await tag('how is the shop getting on?'), 'Shop')
  assert.equal(await tag('the Jarvis orb is stuck'), 'Jarvis')
  assert.equal(await tag('Jarvis is slow today'), 'Jarvis')
  assert.equal(await tag('fix the Jarvis orb', null), 'Jarvis')
})

test('Jarvis used as an address at the start does not count', async () => {
  assert.equal(await tag('Jarvis, how are things?'), 'Blog')
  assert.equal(await tag('hey Jarvis what time is it', null), null)
  assert.equal(await tag('Jarvis, check the Shop'), 'Shop')
  assert.equal(await tag('Jarvis check the Shop'), 'Shop')
  assert.equal(await tag('Okay, Jarvis. Check the Shop'), 'Shop')
  assert.equal(await tag('hey Jarvis, the Jarvis orb is stuck'), 'Jarvis')
})

test('a message naming no project, or two, takes the topic, else none', async () => {
  assert.equal(await tag('yes do that'), 'Blog')
  assert.equal(await tag('compare the Shop and the Blog', 'holiday plans'), 'holiday plans')
  assert.equal(await tag('compare the Shop and the Blog', null), null)
  assert.equal(await tag('yes do that', null), null)
  assert.equal(await tag('off to the workshop'), 'Blog')
})

test('only a mapped project as the topic holds news; a free subject does not hold it or suppress the finish line', async () => {
  const { projectTopic, routeNews } = await import('../src/main/wake.ts')
  assert.equal(projectTopic('shop', mapped), 'Shop')
  assert.equal(projectTopic('holiday plans', mapped), null)
  assert.equal(projectTopic(null, mapped), null)
  const free = projectTopic('holiday plans', mapped)
  assert.equal(routeNews(free, 'Blog', 'info'), 'pass')
  assert.equal(routeNews(free, 'Blog', 'act'), 'pass')
  assert.equal(closed('done', { topic: free }), 'The Blog lead has finished.')
})

test('thanks, good morning and a closing "Jarvis" are an address, not the project', async () => {
  for (const t of ['thanks Jarvis', 'Thank you, Jarvis.', 'good morning Jarvis', 'that is all, Jarvis', 'right, thanks Jarvis!']) assert.equal(await tag(t), 'Blog', t)
  assert.equal(await tag('check the Shop, Jarvis'), 'Shop')
  assert.equal(await tag('thanks for fixing Jarvis'), 'Jarvis')
})

test('directorFree: idle, done, or working with its turn ended', () => {
  assert.equal(directorFree({ status: 'idle' }), true)
  assert.equal(directorFree({ status: 'done' }), true)
  assert.equal(directorFree({ status: 'working' }), false)
  assert.equal(directorFree({ status: 'working', turnEnded: true }), true)
  assert.equal(directorFree({ status: 'needs', turnEnded: true }), false)
  assert.equal(directorFree({ status: null, turnEnded: true }), false)
})

test('the waker delivers to a working Director only when its turn has ended', async () => {
  let ended = false
  const sent: string[] = []
  const w = createWaker(
    { send: async (s) => (sent.push(s), true), directorStatus: () => 'working', directorTurnEnded: () => ended, now: () => 10_000, hour: () => 12 },
    { settleMs: 0 }
  )
  w.event('A is waiting')
  assert.equal(await w.tick(), null)
  ended = true
  assert.match((await w.tick()) ?? '', /A is waiting/)
})

test('event facts go with their batch, through a failed delivery and requeue; keep-warm has none', async () => {
  let t = 0
  let ok = false
  const got: unknown[] = []
  const w = createWaker(
    { send: async (_s, _u, facts) => (got.push(facts), ok), directorStatus: () => 'idle', now: () => t, hour: () => 12 },
    { settleMs: 3000, keepWarmMs: 50 * 60_000 }
  )
  const facts = (lead: string, tellWhenDone: boolean) => ({ leads: [lead], tellWhenDone, holdBack: false, approvalsSeen: 0, guardSendsSeen: 0 })
  const both = { leads: ['lead-a', 'lead-b'], tellWhenDone: true, holdBack: false, approvalsSeen: 0, guardSendsSeen: 0 }
  w.event('A finished', false, facts('lead-a', true))
  w.event('B finished', false, facts('lead-b', false))
  t = 4000
  assert.equal(await w.tick(), null)
  ok = true
  await w.tick()
  assert.deepEqual(got, [both, both])
  w.event('C finished')
  t = 10_000
  await w.tick()
  t += 51 * 60_000
  await w.tick()
  assert.deepEqual(got.slice(2), [undefined, undefined])
  // A line that is not lead news holds the whole batch back.
  w.event('A finished', false, facts('lead-a', true))
  w.event('The topic lapsed')
  t += 4000
  await w.tick()
  assert.deepEqual(got[4], { ...facts('lead-a', true), holdBack: true })
})

test('passive lines never wake the Director: they ride with the next batch that does, in order', async () => {
  const r = rig()
  r.w.event('A has ended.', false, undefined, true)
  r.at(10_000)
  assert.equal(await r.w.tick(), null)
  assert.deepEqual(r.w.pending(), ['A has ended.'])
  r.w.event('B is waiting')
  r.at(12_000)
  assert.equal(await r.w.tick(), null, 'sent before the real line settled')
  // A later passive line does not put the batch off.
  r.w.event('C has ended.', false, undefined, true)
  r.at(13_100)
  assert.equal(await r.w.tick(), '[Jarvis events] A has ended. | B is waiting | C has ended.')
  assert.deepEqual(r.w.pending(), [])
})

test('passive lines do not block keep-warm and are not lost by it', async () => {
  const r = rig()
  r.w.event('A has ended.', false, undefined, true)
  r.at(50 * 60_000)
  assert.equal(await r.w.tick(), KEEP_WARM_TEXT)
  assert.deepEqual(r.w.pending(), ['A has ended.'])
})

/** A waker that notes each batch's text and facts. */
function factsRig() {
  let t = 0
  let ok = true
  const got: { text: string; facts: unknown }[] = []
  const w = createWaker({ send: async (text, _u, facts) => (got.push({ text, facts }), ok), directorStatus: () => 'idle', now: () => t, hour: () => 12 })
  const tick = async (): Promise<string | null> => ((t += 4000), w.tick())
  return { w, got, tick, fail: (f: boolean) => (ok = !f) }
}
const told = { leads: ['lead-a'], tellWhenDone: true, holdBack: false, approvalsSeen: 2, guardSendsSeen: 0 }
const plain = { leads: ['lead-a'], tellWhenDone: false, holdBack: false, approvalsSeen: 2, guardSendsSeen: 0 }

test('a tell-when-done batch goes without the passive lines, which wait for a later one', async () => {
  const r = factsRig()
  r.w.event('approved', false, undefined, true)
  r.w.event('A finished', false, told)
  r.fail(true)
  assert.equal(await r.tick(), null)
  assert.deepEqual(r.w.pending(), ['approved', 'A finished'], 'a failed send lost the order')
  r.fail(false)
  assert.equal(await r.tick(), '[Jarvis events] A finished')
  assert.deepEqual(r.got.at(-1)!.facts, told)
  assert.deepEqual(r.w.pending(), ['approved'])
  assert.equal(await r.tick(), null)
  r.w.event('B finished', false, plain)
  assert.equal(await r.tick(), '[Jarvis events] approved | B finished')
})

test('a passive line holds back an ordinary batch like anything that is not lead news, and never asks to be told', async () => {
  const r = factsRig()
  r.w.event('approved', false, undefined, true)
  r.w.event('A finished', false, plain)
  assert.equal(await r.tick(), '[Jarvis events] approved | A finished')
  assert.deepEqual(r.got.at(-1)!.facts, { ...plain, holdBack: true })
  r.w.event('B has ended.', false, { leads: ['lead-b'], tellWhenDone: true, holdBack: false, approvalsSeen: 1, guardSendsSeen: 0 }, true)
  r.w.event('A finished', false, plain)
  await r.tick()
  assert.deepEqual(r.got.at(-1)!.facts, { leads: ['lead-b', 'lead-a'], tellWhenDone: false, holdBack: false, approvalsSeen: 1, guardSendsSeen: 0 })
})
