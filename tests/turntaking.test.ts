import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJoiner, createReplyQueue, endsWithQuestion, HOLD, holdFor, isRepeat, NEXT, SEGMENT_QUIET_MS, turnPauseMs } from '../src/renderer/src/turns.ts'
import { appendVoiceLog, cleanVoiceEntry } from '../src/main/voicelog.ts'

/** A clock the tests move by hand. */
function clock() {
  let now = 0
  let next = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimer: (fn: () => void, ms: number): number => {
      timers.set(next, { at: now + ms, fn })
      return next++
    },
    clearTimer: (t: unknown): void => void timers.delete(t as number),
    advance(ms: number): void {
      const end = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].fn()
      }
      now = end
    }
  }
}
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

test('how long a turn is held depends on how it ends', () => {
  assert.equal(holdFor('Let’s change that to'), HOLD.unfinished)
  assert.equal(holdFor('Can you hear me?'), HOLD.question) // was 0: a question can be mid-thought
  assert.equal(holdFor('That is done.'), HOLD.period)
  assert.equal(holdFor('they come back with responses'), HOLD.unfinished) // was 1500 (noStop): no stop now counts as unfinished
})

test('a fragment is joined to speech that starts again during the hold, however long it takes to say and transcribe', () => {
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), ...c })
  j.speaking(true)
  j.speaking(false)
  j.transcribing()
  c.advance(4000) // transcribing a long while: the hold has not started
  j.text('Let’s change that to', 1)
  c.advance(2900)
  assert.deepEqual(sent, [])
  j.speaking(true) // the user starts again 2.9 s into the hold
  c.advance(10_000) // and talks for a long time: still held
  j.speaking(false)
  j.transcribing()
  c.advance(5000) // slow transcription
  assert.deepEqual(sent, [])
  j.text('9 30 for the time and then maybe Sunday for the recap.', 2)
  c.advance(HOLD.period - 1)
  assert.deepEqual(sent, [])
  c.advance(2)
  assert.deepEqual(sent, ['Let’s change that to 9 30 for the time and then maybe Sunday for the recap.'])
})

test('a turn with no stop waits the full pause for more', () => {
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), ...c })
  j.transcribing()
  j.text('because for example we have four leads and they come back with responses', 1)
  j.speaking(true)
  c.advance(600)
  j.speaking(false)
  j.transcribing()
  j.text('if they all come back at once, I need to answer each.', 2)
  c.advance(HOLD.period + 1)
  assert.equal(sent.length, 1)
  assert.match(sent[0], /responses if they all come back/)
})

test('a clear question is sent at once, and a piece cut by the safety stop is held for its continuation', () => {
  const c = clock()
  const sent: { t: string; parts: number }[] = []
  const j = createJoiner({ send: (t, i) => sent.push({ t, parts: i.parts }), ...c })
  j.transcribing()
  j.text('Can you hear me?', 1)
  assert.equal(sent.length, 0) // was sent at once; now held HOLD.question
  c.advance(HOLD.question + 1)
  assert.equal(sent.length, 1)
  j.transcribing()
  j.text('a long thought split by the safety stop.', 2, true)
  c.advance(1000)
  assert.equal(sent.length, 1)
  j.transcribing()
  j.text('and the rest of it.', 3)
  c.advance(HOLD.period + 1)
  assert.deepEqual(sent[1], { t: 'a long thought split by the safety stop. and the rest of it.', parts: 2 })
})

test('a dropped piece lets the hold carry on, and a turn heard twice is not sent twice', () => {
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), ...c })
  j.transcribing()
  j.text('Let’s change that to', 1)
  j.speaking(true) // a cough
  j.speaking(false)
  j.transcribing()
  j.nothing()
  c.advance(HOLD.unfinished + 1)
  assert.deepEqual(sent, ['Let’s change that to'])
  const prev = { text: "What the heck? I'm just talking to her right now.", at: 1000 }
  assert.ok(isRepeat(prev, "what the heck I'm just talking to her right now", 5000))
  assert.ok(!isRepeat(prev, "what the heck I'm just talking to her right now", 30_000))
  assert.ok(!isRepeat({ text: 'Yes.', at: 0 }, 'yes', 1000))
})

test('questions and "next" are recognised', () => {
  assert.ok(endsWithQuestion('Want me to start on it?'))
  assert.ok(!endsWithQuestion('Done. Starting now.'))
  for (const t of ['Next.', 'next one', 'Skip that', 'go on']) assert.ok(NEXT.test(t), t)
  assert.ok(!NEXT.test('what is next on the list'))
})

test('replies are said one at a time, and a question waits for its answer before the next', async () => {
  const c = clock()
  const said: string[] = []
  const q = createReplyQueue({ speak: async (t) => (said.push(t), true), ...c })
  q.push('Alpha is done. Want me to merge?')
  q.push('Beta finished. Anything else?')
  q.push('Strategy helper needs a decision.')
  await tick()
  assert.deepEqual(said, ['Alpha is done. Want me to merge?'])
  assert.equal(q.size(), 2)
  assert.ok(q.holding())
  q.answered() // the user answers; Jarvis's reply to the answer comes first
  c.advance(10_000)
  await tick()
  assert.equal(said.length, 1)
  q.push('Merged.', { first: true })
  await tick()
  assert.deepEqual(said, ['Alpha is done. Want me to merge?', 'Merged.', 'Beta finished. Anything else?'])
  q.next() // "next" releases the third after the second's question
  await tick()
  assert.equal(said.length, 4)
  assert.equal(q.size(), 0)
})

test('a waiting reply is released after a timeout, and Mute drops them', async () => {
  const c = clock()
  const said: string[] = []
  const q = createReplyQueue({ speak: async (t) => (said.push(t), true), answerMs: 45_000, ...c })
  q.push('First, ok?')
  q.push('Second.')
  await tick()
  c.advance(44_000)
  await tick()
  assert.equal(said.length, 1)
  c.advance(2000)
  await tick()
  assert.deepEqual(said, ['First, ok?', 'Second.'])
  q.push('Third?')
  q.push('Fourth.')
  await tick()
  q.clear()
  c.advance(60_000)
  await tick()
  assert.equal(said.length, 3)
})

test('talking over a reply pauses the waiting ones; a pause with nothing queued holds nothing', async () => {
  const c = clock()
  const said: string[] = []
  const q = createReplyQueue({ speak: async (t) => (said.push(t), true), ...c })
  q.pause()
  q.push('Hello.')
  await tick()
  assert.deepEqual(said, ['Hello.'])
  let release!: () => void
  const q2 = createReplyQueue({ speak: (t) => (said.push(t), new Promise<boolean>((r) => (release = () => r(true)))), ...c })
  q2.push('Long one.')
  q2.push('Next one.')
  await tick()
  q2.pause() // barge-in while the first is playing
  release()
  await tick()
  assert.ok(!said.includes('Next one.'))
  q2.answered()
  q2.push('Answer.', { first: true })
  await tick()
  assert.ok(said.includes('Answer.'))
})

test('the voice log keeps numbers and reasons only, and stays small', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-vlog-'))
  const f = join(dir, 'voice-log.jsonl')
  assert.equal(cleanVoiceEntry({ kind: 'bogus' }), null)
  const e = cleanVoiceEntry({ kind: 'utterance', id: 1, start: 1, end: 2, peak: 0.2, mean: 0.05, floor: 0.004, threshold: 0.012, ended: 'max length', text: 'secret words' })!
  assert.equal(e.ended, 'max length')
  assert.ok(!('text' in e))
  for (let i = 0; i < 400; i++) appendVoiceLog(f, { kind: 'turn', ids: [i], action: 'sent', parts: 1, words: 5, held: false }, 5000)
  assert.ok(existsSync(f) && statSync(f).size <= 5200)
  assert.equal(JSON.parse(readFileSync(f, 'utf8').trim().split('\n').pop()!).ids[0], 399)
})

test('the brief line says running, done or failed with the real times and reason', async () => {
  const { briefLine } = await import('../src/renderer/src/briefLine.ts')
  const t = Date.now()
  const run = briefLine({ state: 'running', title: 'Morning brief', startedAt: t })
  assert.match(run.text, /^Writing the morning brief, started \d\d:\d\d$/)
  assert.equal(run.tone, 'working')
  assert.match(briefLine({ state: 'done', title: 'Weekly recap', startedAt: t, endedAt: t + 1000 }).text, /^Weekly recap written at \d\d:\d\d, in your inbox$/)
  const f = briefLine({ state: 'failed', title: 'Morning brief', startedAt: t, endedAt: t, why: 'the broker key was refused' })
  assert.match(f.text, /failed at \d\d:\d\d: the broker key was refused$/)
  assert.equal(f.tone, 'failed')
  assert.doesNotMatch(run.text, /%|\d+ of \d+/)
})

test('a fragment ending in a question is not sent while the user is still speaking', () => {
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), ...c })
  j.speaking(true)
  j.transcribing()
  j.text('Pat here, can you hear me?', 1)
  c.advance(10_000)
  assert.deepEqual(sent, [])
  j.speaking(false)
  assert.deepEqual(sent, []) // was sent as the user went quiet; now held HOLD.question
  c.advance(HOLD.question + 1)
  assert.deepEqual(sent, ['Pat here, can you hear me?'])
})

test('a fragment ending in a question waits for another transcription in flight, then joins it', () => {
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), ...c })
  j.transcribing()
  j.transcribing()
  j.text('Can you hear me?', 1)
  assert.deepEqual(sent, [])
  j.text('And one more thing?', 2)
  assert.deepEqual(sent, [])
  c.advance(HOLD.question + 1) // was sent at once; now held HOLD.question
  assert.deepEqual(sent, ['Can you hear me? And one more thing?'])
})

test('busy follows talking, transcribing and holding, and the turn is sent before busy goes false', () => {
  const c = clock()
  const log: string[] = []
  const j = createJoiner({ send: (t) => log.push(`send:${t}`), busy: (b) => log.push(`busy:${b}`), ...c })
  j.transcribing()
  j.text('Can you hear me?', 1)
  assert.deepEqual(log, ['busy:true'])
  c.advance(HOLD.question + 1) // was sent at once; now held HOLD.question
  assert.deepEqual(log, ['busy:true', 'send:Can you hear me?', 'busy:false'])
  log.length = 0
  j.transcribing()
  j.text('That is done.', 2)
  c.advance(HOLD.period + 1)
  assert.deepEqual(log, ['busy:true', 'send:That is done.', 'busy:false'])
})

test('busy goes false after noise and after reset', () => {
  const c = clock()
  const log: boolean[] = []
  const j = createJoiner({ send: () => {}, busy: (b) => log.push(b), ...c })
  j.speaking(true)
  j.transcribing()
  j.speaking(false)
  j.nothing()
  assert.deepEqual(log, [true, false])
  log.length = 0
  j.transcribing()
  j.text('Let’s change that to', 1)
  j.reset()
  assert.deepEqual(log, [true, false])
})

test('the real cut-offs now wait: a trailing ellipsis and a short opener', () => {
  // Old values in comments.
  assert.equal(holdFor("but I'm going to be using the previous ones as..."), 3000) // was 600: "..." read as a full stop
  assert.equal(holdFor('Okay, so right now'), 3000) // was 1500
  assert.equal(holdFor('and then I thought…"'), 3000)
  assert.equal(holdFor('Well, (maybe...)'), 3000)
})

test('unfinished means ellipsis, comma, no stop, or a trailing function word', () => {
  for (const t of ['Let me think,', 'so I was going to', 'that is for my.', 'It was, um.', "I think I'm", 'Right, I want', 'we could just', 'It depends on the.', 'I went to the.'])
    assert.equal(holdFor(t, 2500), 2500, t)
  assert.equal(holdFor('Okay, so right now', 5000), 5000)
})

test('a finished sentence gets a short wait, a question or exclamation a shorter one', () => {
  assert.equal(holdFor('That is done.'), 700)
  assert.equal(holdFor('That is done."'), 700)
  assert.equal(holdFor('Is that done?'), 400)
  assert.equal(holdFor('Great!'), 400)
  assert.equal(holdFor('Is that done?', 5000), 400)
})

test('the joiner reads the pause setting each time it holds, and waits are segment quiet plus the hold', () => {
  assert.equal(SEGMENT_QUIET_MS, 900)
  let pause = 2000
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), pauseMs: () => pause, ...c })
  j.transcribing()
  j.text('Okay, so right now', 1)
  c.advance(1999)
  assert.equal(sent.length, 0)
  c.advance(2)
  assert.equal(sent.length, 1)
  pause = 4000 // changed in Settings: the next turn uses it
  j.transcribing()
  j.text('and then there is', 2)
  c.advance(3999)
  assert.equal(sent.length, 1)
  c.advance(2)
  assert.equal(sent.length, 2)
  // Total wait after the user stops: finished about 900 + 700, unfinished about 900 + pause.
  assert.equal(SEGMENT_QUIET_MS + holdFor('That is done.'), 1600)
  assert.equal(SEGMENT_QUIET_MS + holdFor('so right now', 4000), 4900)
})

test('a piece cut by the length limit waits the setting, and the default is 3 s', () => {
  const c = clock()
  const sent: string[] = []
  const j = createJoiner({ send: (t) => sent.push(t), ...c })
  j.transcribing()
  j.text('A finished sentence cut by the cap.', 1, true)
  c.advance(2999)
  assert.equal(sent.length, 0)
  c.advance(2)
  assert.equal(sent.length, 1)
})

test('weak trailing words do not override a full stop, strong ones do', () => {
  assert.equal(holdFor('Thank you.'), 700)
  assert.equal(holdFor('I saw her.'), 700)
  assert.equal(holdFor('I love you.'), 700)
  assert.equal(holdFor("That's what I meant, that is."), 700)
  assert.equal(holdFor('Me too, I.'), 700)
  assert.equal(holdFor('Can you?'), 400)
  assert.equal(holdFor("but I'm going to be using the previous ones as...", 2500), 2500)
  assert.equal(holdFor('I put it next to the.', 2500), 2500)
  assert.equal(holdFor('Okay, so right now', 2500), 2500)
  assert.equal(holdFor('I love you', 2500), 2500) // no stop at all: unfinished
})

test('words that often end a finished sentence do not override a full stop', () => {
  for (const t of ['I think so.', 'Yes, you can.', 'That is what I need.', 'I would love to.', 'Turn it on.', 'Log in.']) assert.equal(holdFor(t, 2500), 700, t)
  for (const t of ['I think so', 'Yes, you can', 'Turn it on']) assert.equal(holdFor(t, 2500), 2500, t) // no stop: still unfinished
})

for (const [first, rest] of [["I'm using the previous ones as...", 'a base for the new ones.'], ['Okay, so right now', 'I am looking at the plan.']]) {
  test(`a thought paused after "${first}" is sent once, joined with its continuation`, () => {
    const c = clock()
    const sent: { t: string; parts: number }[] = []
    const j = createJoiner({ send: (t, i) => sent.push({ t, parts: i.parts }), ...c })
    j.speaking(true)
    j.speaking(false)
    j.transcribing()
    j.text(first, 1)
    c.advance(2900)
    assert.equal(sent.length, 0)
    j.speaking(true)
    c.advance(5000)
    j.speaking(false)
    j.transcribing()
    j.text(rest, 2)
    c.advance(HOLD.period + 1)
    assert.deepEqual(sent, [{ t: `${first} ${rest}`, parts: 2 }])
  })
}

test('the pause setting accepts only 2, 3, 4 or 5 seconds', () => {
  const g = globalThis as { localStorage?: unknown }
  const old = g.localStorage
  let v: string | null = null
  g.localStorage = { getItem: () => v }
  try {
    for (const [stored, want] of [[null, 3000], ['', 3000], ['abc', 3000], ['2500', 3000], ['1999', 3000], ['4000', 4000], ['2000', 2000], ['5000', 5000]] as const) {
      v = stored
      assert.equal(turnPauseMs(), want, String(stored))
    }
  } finally {
    g.localStorage = old
  }
})
