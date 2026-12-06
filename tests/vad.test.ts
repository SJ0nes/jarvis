import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDetector, type VadEvent } from '../src/renderer/src/vad.ts'
import { cleanVoiceEntry } from '../src/main/voicelog.ts'

// Drives the detector with one level per 20 ms frame and collects (event, time) pairs.
function rig() {
  const det = createDetector({ endMs: 2000 })
  let now = 0
  const events: { e: VadEvent; at: number }[] = []
  const frame = (level: number, play = 0, jarvisSpeaking = false): void => {
    now += 20
    const e = det.step({ level, play, jarvisSpeaking, now })
    if (e) events.push({ e, at: now })
  }
  const run = (ms: number, fn: (i: number) => [number, number?, boolean?]): void => {
    for (let i = 0; i < ms / 20; i++) frame(...fn(i))
  }
  return { det, events, frame, run, time: () => now }
}
const of = (events: { e: VadEvent; at: number }[], type: string) => events.filter((x) => x.e.type === type)

test('speech with a 20 ms dip every 100 ms starts within 300 ms (the old consecutive-frames rule never started on it)', () => {
  const r = rig()
  r.run(1000, () => [0.002])
  const t0 = r.time()
  r.run(1000, (i) => [i % 5 === 4 ? 0.002 : 0.05])
  const start = of(r.events, 'start')[0]
  assert.ok(start, 'no start')
  assert.ok(start.at - t0 <= 300, `started after ${start.at - t0} ms`)
  assert.ok((start.e as { onsetMs: number }).onsetMs >= 160)
})

test('Jarvis echo alone (0.3 x playback, 20 s) never barges in', () => {
  const r = rig()
  r.run(20_000, (i) => {
    const play = 0.125 + 0.075 * Math.sin(i / 7)
    return [0.3 * play, play, true]
  })
  assert.equal(of(r.events, 'barge').length, 0)
  assert.equal(of(r.events, 'start').length, 0)
})

test('a short echo burst that starts a segment while Jarvis speaks ends as echo, with no barge', () => {
  const r = rig()
  r.run(1000, () => [0.015, 0.05, true])
  r.run(200, () => [0.3, 0.05, true]) // 200 ms burst: enough to start, too short to barge
  r.run(3000, () => [0.015, 0.05, true])
  assert.equal(of(r.events, 'start').length, 1)
  assert.equal(of(r.events, 'barge').length, 0)
  const end = of(r.events, 'end')[0]
  assert.deepEqual(end.e, { type: 'end', ended: 'echo' })
  assert.equal(of(r.events, 'confirm').length, 0)
  assert.equal((of(r.events, 'start')[0].e as { tentative?: boolean }).tentative, true)
})

test('the user at 4x the echo, with dips, barges within 500 ms of his first frame', () => {
  const r = rig()
  r.run(1000, () => [0.3 * 0.1, 0.1, true])
  const t0 = r.time()
  r.run(1000, (i) => [i % 5 === 4 ? 0.01 : 0.12, 0.1, true])
  const barge = of(r.events, 'barge')
  assert.equal(barge.length, 1)
  assert.ok(barge[0].at - t0 <= 500, `barged after ${barge[0].at - t0} ms`)
  assert.ok((barge[0].e as { echo: number }).echo >= 0.3)
  // A start while Jarvis speaks is tentative; the confirm comes at the barge, not before.
  const start = of(r.events, 'start')[0]
  const confirm = of(r.events, 'confirm')
  assert.equal((start.e as { tentative?: boolean }).tentative, true)
  assert.equal(confirm.length, 1)
  assert.ok(confirm[0].at >= start.at && confirm[0].at <= barge[0].at)
})

test('a 700 ms gap between sentences (playback 0, Jarvis still speaking): room noise does not barge, the user does', () => {
  const rg = rig()
  rg.run(1000, () => [0.03, 0.1, true])
  rg.run(700, () => [0.01, 0, true])
  assert.equal(of(rg.events, 'barge').length, 0)
  rg.run(100, () => [0.03, 0.1, true])
  const r = rig()
  r.run(1000, () => [0.03, 0.1, true])
  const t0 = r.time()
  r.run(700, (i) => [i % 5 === 4 ? 0.01 : 0.12, 0, true])
  const barge = of(r.events, 'barge')
  assert.equal(barge.length, 1)
  assert.ok(barge[0].at - t0 <= 500)
})

test('a quiet user just under the gate (2.4x echo) is not learned as echo, and 4x still barges', () => {
  const r = rig()
  r.run(2000, () => [0.03, 0.1, true])
  const e0 = r.det.state().echo
  r.run(3000, () => [2.4 * e0 * 0.1, 0.1, true])
  assert.ok(Math.abs(r.det.state().echo - e0) <= 0.2 * e0, `echo moved ${e0} -> ${r.det.state().echo}`)
  assert.equal(of(r.events, 'barge').length, 0)
  r.run(600, () => [4 * e0 * 0.1, 0.1, true])
  assert.equal(of(r.events, 'barge').length, 1)
})

test('steady noise at 0.011 for 10 s does not start an utterance that sticks, and quiet speech at 0.05 then starts', () => {
  const r = rig()
  r.run(10_000, () => [0.011])
  const started = of(r.events, 'start').length
  const ended = of(r.events, 'end').length
  assert.ok(started - ended <= 0, `${started} started, ${ended} ended`)
  r.run(1000, () => [0.05])
  assert.equal(of(r.events, 'start').length, started + 1)
})

test('a user already mid-utterance when Jarvis starts speaking, and keeps talking, barges in', () => {
  const r = rig()
  r.run(600, () => [0.1])
  assert.equal(of(r.events, 'start').length, 1)
  r.run(1000, () => [0.1 + 0.3 * 0.05, 0.05, true])
  assert.equal(of(r.events, 'barge').length, 1)
  // Barge fires once per time Jarvis speaks, and again after he stops and starts.
  r.run(500, () => [0.1, 0.05, true])
  assert.equal(of(r.events, 'barge').length, 1)
  r.run(500, () => [0.1]) // longer than the echo tail, so a new speaking stretch
  r.run(600, () => [0.1, 0.05, true])
  assert.equal(of(r.events, 'barge').length, 2)
})

test('playback with word gaps keeps the echo estimate at or below 1, and the user can still barge in', () => {
  const r = rig()
  // 400 ms cycle: 340 ms of words, then a 60 ms gap where playback drops but the echo of the last word holds.
  r.run(20_000, (i) => (i % 20 < 17 ? [0.03, 0.1, true] : [0.03, 0.001, true]))
  assert.ok(r.det.state().echo <= 1)
  assert.equal(of(r.events, 'barge').length, 0)
  const t0 = r.time()
  r.run(1000, (i) => [i % 5 === 4 ? 0.01 : 0.12, i % 20 < 17 ? 0.1 : 0.001, true])
  const barge = of(r.events, 'barge')
  assert.equal(barge.length, 1)
  assert.ok(barge[0].at - t0 <= 500, `barged after ${barge[0].at - t0} ms`)
})

test('a segment that starts while Jarvis speaks and goes on after he stops ends as quiet, not echo', () => {
  const r = rig()
  r.run(1000, () => [0.015, 0.05, true])
  r.run(200, () => [0.3, 0.05, true])
  r.run(1000, () => [0.1])
  r.run(3000, () => [0.002])
  assert.equal(of(r.events, 'start').length, 1)
  assert.deepEqual(of(r.events, 'end')[0].e, { type: 'end', ended: 'quiet' })
})

test('the echo tail after Jarvis stops does not confirm a tentative segment; the user 600 ms later does', () => {
  const tail = (r: ReturnType<typeof rig>): void => {
    r.run(1000, () => [0.015, 0.05, true])
    r.run(200, () => [0.3, 0.05, true]) // tentative start
    r.run(300, (i) => [0.015 * (1 - i / 15), 0]) // Jarvis stopped; his echo decays over 300 ms
  }
  const a = rig()
  tail(a)
  a.run(3000, () => [0.002])
  assert.equal(of(a.events, 'confirm').length, 0)
  assert.deepEqual(of(a.events, 'end')[0].e, { type: 'end', ended: 'echo' })
  const b = rig()
  tail(b)
  b.run(300, () => [0.002])
  b.run(600, () => [0.1])
  b.run(3000, () => [0.002])
  assert.equal(of(b.events, 'confirm').length, 1)
  assert.deepEqual(of(b.events, 'end')[0].e, { type: 'end', ended: 'quiet' })
})

test('the noise floor does not rise during playback but does when Jarvis is silent', () => {
  const r = rig()
  r.run(10_000, () => [0.006, 0.05, true])
  assert.equal(r.det.state().floor, 0.004)
  r.run(10_000, () => [0.006])
  assert.ok(r.det.state().floor > 0.004)
  assert.ok(r.det.state().floor <= 0.02)
})

test('cleanVoiceEntry keeps the barge and mic kinds and fields and drops unknown ones', () => {
  const b = cleanVoiceEntry({ kind: 'barge', bargeMs: 260, level: 0.1, play: 0.05, echo: 0.3, words: 'secret', extra: 1 })
  assert.ok(b)
  assert.equal(b.bargeMs, 260)
  assert.equal(b.echo, 0.3)
  assert.equal(b.extra, undefined)
  assert.equal(b.words, undefined)
  const m = cleanVoiceEntry({ kind: 'mic', echoCancellation: true, echoCancellationType: 'system', autoGainControl: false, noiseSuppression: true, sampleRate: 48000, other: 'x' })
  assert.deepEqual({ ...m, at: 0 }, { kind: 'mic', at: 0, echoCancellation: true, echoCancellationType: 'system', autoGainControl: false, noiseSuppression: true, sampleRate: 48000 })
  assert.equal(cleanVoiceEntry({ kind: 'transcript', text: 'hi' }), null)
  assert.equal(cleanVoiceEntry({ kind: 'utterance', onsetMs: 180 })?.onsetMs, 180)
})

test('Jarvis speaking with an unreadable playback level (play always 0) and echo 0.03 for 5 s never barges or confirms', () => {
  const r = rig()
  r.run(5000, () => [0.03, 0, true])
  assert.equal(of(r.events, 'barge').length, 0)
  assert.equal(of(r.events, 'confirm').length, 0)
})

test('the segment stats show the gate, playback peak and whether it began over Jarvis', () => {
  const r = rig()
  r.run(1000, () => [0.3 * 0.1, 0.1, true])
  r.run(600, () => [0.5, 0.1, true])
  const s = r.det.state()
  assert.equal(s.overJarvis, true)
  assert.ok(Math.abs(s.playPeak - 0.1) < 1e-9)
  assert.ok(s.gate > 0.07)
  assert.ok(s.echo > 0)
})

test('cleanVoiceEntry keeps the segment stats on an utterance as numbers and a boolean only', () => {
  const u = cleanVoiceEntry({ kind: 'utterance', gate: 0.08, echo: 0.3, playPeak: 0.1, overJarvis: true, text: 'secret' })
  assert.ok(u)
  assert.deepEqual({ gate: u.gate, echo: u.echo, playPeak: u.playPeak, overJarvis: u.overJarvis, text: u.text }, { gate: 0.08, echo: 0.3, playPeak: 0.1, overJarvis: true, text: undefined })
  const bad = cleanVoiceEntry({ kind: 'utterance', gate: 'x', overJarvis: 'yes' })
  assert.equal(bad?.gate, undefined)
  assert.equal(bad?.overJarvis, undefined)
})

test('a long gap after a sentence that faded out keeps the gate from its loudest part: reverb does not barge or confirm', () => {
  const r = rig()
  r.run(1000, () => [0.3 * 0.2, 0.2, true])
  r.run(60, (i) => [0.004, 0.2 - (0.19 * (i + 1)) / 3, true])
  r.run(900, () => [0.04, 0, true])
  assert.equal(of(r.events, 'barge').length, 0)
  assert.equal(of(r.events, 'confirm').length, 0)
})

test('lone blips after Jarvis stops do not confirm a tentative echo segment, which ends as echo', () => {
  const r = rig()
  r.run(1000, () => [0.015, 0.05, true])
  r.run(200, () => [0.3, 0.05, true])
  r.run(1000, () => [0.002, 0, false])
  r.run(3000, (i) => [i % 15 === 0 ? 0.03 : 0.002, 0, false])
  assert.equal(of(r.events, 'confirm').length, 0)
  assert.deepEqual(of(r.events, 'end')[0]?.e, { type: 'end', ended: 'echo' })
})
