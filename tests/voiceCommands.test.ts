import { test } from 'node:test'
import assert from 'node:assert/strict'
import { confirmOnly, matchCommand, parseThumbs, readCommands, type ReadDeps, type VoiceCommand } from '../src/main/voiceCommands.ts'
import type { ClaudeUsage } from '../src/shared/types'

const NOW = new Date(2026, 0, 5, 14, 5).getTime()
const deps = (over: Partial<ReadDeps> = {}): ReadDeps => ({ now: () => NOW, inbox: () => 0, leads: () => [], limits: () => null, ...over })
const id = (text: string): string | null => matchCommand(readCommands(deps()), text)?.id ?? null
const say = async (text: string, over: Partial<ReadDeps> = {}): Promise<string> => (await matchCommand(readCommands(deps(over)), text)!.run()).say

test('thumbs: the phrase, the lead and the words after it', async () => {
  assert.deepEqual(parseThumbs('thumbs up'), { up: true, want: '', words: '', explicit: false })
  assert.deepEqual(parseThumbs('Thumbs down for alpha, it missed the point'), { up: false, want: 'alpha', words: 'it missed the point', explicit: true })
  assert.deepEqual(parseThumbs('thumbs up alpha great work'), { up: true, want: 'alpha', words: 'great work', explicit: false })
  assert.equal(parseThumbs('thumb tacks'), null)
  const got: unknown[] = []
  const over = { rateTask: (w: string, u: boolean, x: string, l?: boolean) => (got.push([w, u, x, l]), 'noted') }
  const c = matchCommand(readCommands(deps(over)), 'Hey Jarvis, thumbs down for beta, too slow')!
  assert.equal(c.id, 'thumbs')
  assert.equal((await c.run('Hey Jarvis, thumbs down for beta, too slow')).say, 'noted')
  assert.deepEqual(got, [['beta', false, 'too slow', false]])
  assert.equal(matchCommand(readCommands(deps()), 'thumbs up'), null)
})

test('thumbs: without "for" the first word may be words, not a name (loose); with "for" it is a name', async () => {
  const got: unknown[] = []
  const over = { rateTask: (w: string, u: boolean, x: string, l?: boolean) => (got.push([w, u, x, l]), 'noted') }
  const run = async (t: string): Promise<unknown> => matchCommand(readCommands(deps(over)), t)!.run(t)
  await run('thumbs up, nice work')
  await run('thumbs up for nice, work')
  assert.deepEqual(got, [['nice', true, 'work', true], ['nice', true, 'work', false]])
})

test('every listed phrase matches its command', () => {
  const listed: Record<string, string[]> = {
    time: ['what time is it', 'whats the time'],
    inbox: ['inbox count', 'how many in my inbox', 'how many items are in my inbox', 'how many things are in my inbox'],
    leads: ['which leads are running', 'what leads are running', 'which leads are working'],
    usage: ['plan usage', 'whats my plan usage', 'what is my plan usage', 'how much of my plan have i used']
  }
  for (const [command, phrases] of Object.entries(listed)) for (const p of phrases) assert.equal(id(p), command, p)
})

test('case, apostrophes, punctuation and the allowed openers and closers', () => {
  for (const t of ["What's the time?", 'What’s   the time', 'Hey Jarvis, what time is it?', 'OK Jarvis what time is it', 'okay, jarvis. what time is it', 'Jarvis, what time is it',
    'please what time is it', 'Can you what time is it', 'could you whats the time please', 'what time is it, Jarvis?', 'Hey Jarvis please what time is it']) assert.equal(id(t), 'time', t)
})

test('near misses fall through', () => {
  for (const t of ['', '?', 'jarvis', 'please', 'what time is it in tokyo', 'what time is it there', 'do you know what time it is', 'what time is', 'time', 'tell me what time it is',
    'hi jarvis what time is it', 'please please what time is it', 'what time is it please please', 'whats the time and the weather', 'how many in my inbox are urgent',
    'which leads are running late', 'plan usage for the demo project', 'what time is it. then close everything']) assert.equal(id(t), null, t)
})

test('an entry without a valid effect mark is not loaded, and a shared phrase matches neither', () => {
  const entry = (name: string, effect: unknown): VoiceCommand => ({ id: name, effect: effect as 'read', phrases: ['do it'], run: () => ({ say: '', result: 'ok' }) })
  for (const bad of [undefined, '', 'delete', 'always-ask']) assert.equal(matchCommand([entry('a', bad)], 'do it'), null, String(bad))
  assert.equal(matchCommand([entry('a', 'read'), entry('b', undefined)], 'do it')?.id, 'a')
  assert.equal(matchCommand([entry('a', 'read'), entry('b', 'change')], 'do it'), null)
  assert.ok(readCommands(deps()).every((c) => c.effect === 'read'))
})

test('a command with confirm is only loaded when its effect is change', () => {
  const entry = (effect: 'read' | 'change'): VoiceCommand => ({
    id: 'c', effect, phrases: ['do it'], run: confirmOnly, confirm: () => ({ kind: 'refuse', say: 'no', result: 'no' })
  })
  assert.equal(matchCommand([entry('read')], 'do it'), null)
  assert.equal(matchCommand([entry('change')], 'do it')?.id, 'c')
  assert.equal(confirmOnly().result, 'failed')
})

test('time and inbox count', async () => {
  assert.equal(await say('whats the time'), 'It is 14:05.')
  assert.equal(await say('inbox count'), 'Your inbox is empty.')
  assert.equal(await say('inbox count', { inbox: () => 1 }), 'There is 1 item in your inbox.')
  assert.equal(await say('inbox count', { inbox: () => 3 }), 'There are 3 items in your inbox.')
})

test('running leads', async () => {
  assert.equal(await say('which leads are running'), 'No leads are running.')
  const leads = () => [{ name: 'Demo lead', status: 'working' }, { name: 'Other lead', status: 'needs' }]
  assert.equal(await say('which leads are running', { leads }), '2 leads: Demo lead is working; Other lead needs an answer.')
})

test('plan usage never invents a number', async () => {
  assert.equal(await say('plan usage'), 'Plan usage is not available: there is no current reading from Claude Code.')
  const limits = (fiveHour: number | null, sevenDay: number | null, ageMin: number) => (): ClaudeUsage['limits'] => ({
    fiveHour: fiveHour === null ? null : { usedPct: fiveHour, resetsAt: null },
    sevenDay: sevenDay === null ? null : { usedPct: sevenDay, resetsAt: null },
    at: NOW - ageMin * 60_000
  })
  assert.equal(await say('plan usage', { limits: limits(41.6, 10, 10) }), 'Five hour limit: 42 percent used. Weekly limit: 10 percent used.')
  assert.equal(await say('plan usage', { limits: limits(null, 10, 25) }), 'Five hour limit: not available, no current reading for it. Weekly limit: 10 percent used. That reading is 25 minutes old.')
  assert.match(await say('plan usage', { limits: limits(5, null, 180) }), /Weekly limit: not available.*That reading is 3 hours old\.$/)
})

test('plan commands load only with their deps, and run through the deps', async () => {
  assert.equal(id('pause everything'), null)
  assert.equal(id('resume'), null)
  const calls: string[] = []
  const plan: Partial<ReadDeps> = {
    pausePlan: () => { calls.push('pause'); return 'Paused.' },
    resumePlan: () => { calls.push('resume'); return 'Resumed.' },
    shutNow: async () => ({ safe: false, at: 1, summary: 'Not safe.', rows: [{ id: 'a', name: 'alpha', verdict: 'no', reasons: ['uncommitted files'] }, { id: 'b', name: 'beta', verdict: 'yes', reasons: [] }, { id: 'c', name: 'gamma', verdict: 'n/a', reasons: ['git unreadable'] }] })
  }
  const ids = (t: string): string | null => matchCommand(readCommands(deps(plan)), t)?.id ?? null
  assert.equal(ids('Pause everything.'), 'pause-everything')
  assert.equal(ids('hey jarvis resume'), 'resume-everything')
  assert.equal(ids('resume everything'), 'resume-everything')
  assert.equal(ids('is it safe to shut down?'), 'safe-to-shut-down')
  assert.equal(ids('safe to shut down'), 'safe-to-shut-down')
  assert.equal(ids('pause'), null)
  assert.equal(ids('pause everything after lunch'), null)
  assert.equal(await say('pause everything', plan), 'Paused.')
  assert.equal(await say('resume', plan), 'Resumed.')
  assert.deepEqual(calls, ['pause', 'resume'])
  assert.equal(await say('safe to shut down', plan), 'Not safe. alpha: no, uncommitted files. gamma: not available, git unreadable.')
})
