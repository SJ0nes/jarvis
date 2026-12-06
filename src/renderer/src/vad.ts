// Voice-activity detector for the hands-free conversation. Pure: it is fed one level per 20 ms frame and says when
// an utterance starts or ends and when the user talks over Jarvis. No audio, no DOM, so tests can drive it.

export const FRAME_MS = 20
export const START_MS = 160 // this much speech starts an utterance
export const BARGE_MS = 240 // this much of the user over Jarvis's voice interrupts it
// A guess, to be tuned from the voice log (the old fixed value was 0.012).
export const MIN_LEVEL = 0.01
const FLOOR_CAP = 0.01 // threshold is at most 0.03, so soft speech cannot creep the floor up past itself
const ECHO_MIN = 0.05
const ECHO_MAX = 1
const ECHO_LEARN_PLAY = 0.02 // learn the echo only while the playback is clearly loud
const ECHO_START = 0.3 // so a first reply is not wide open before the echo has been measured
const ECHO_MARGIN = 2.5 // the user must be this much louder than the echo Jarvis's own voice should make
const PLAY_WINDOW_MS = 500 // echo and output latency arrive late, so compare with the playback peak of the last moments
const TAIL_MS = 400 // after Jarvis stops, his echo tail still counts as him
const NO_PLAY_LEVEL = 0.05 // minimum mic level to count as the user while no playback level has been seen
const RESET_MS = 200 // this much continuous non-speech clears the evidence

export interface Frame {
  /** Mic RMS of this 20 ms frame. */
  level: number
  /** RMS of Jarvis's playback right now; 0 when silent. */
  play: number
  jarvisSpeaking: boolean
  /** Milliseconds, any steady clock. */
  now: number
}

export type VadEvent =
  /** `tentative`: it began while Jarvis spoke, so it may be his echo; a `confirm` follows if it was the user. */
  | { type: 'start'; onsetMs: number; tentative?: true }
  | { type: 'confirm' }
  | { type: 'barge'; bargeMs: number; level: number; play: number; echo: number }
  | { type: 'end'; ended: 'quiet' | 'max length' | 'echo' }

/** How the segment in progress (or the last one) looked to the echo gate, for the voice log. */
export interface SegmentStats {
  /** Highest echo gate (echo x playback peak x margin) during the segment; 0 when Jarvis was silent throughout. */
  gate: number
  /** Highest playback peak during the segment. */
  playPeak: number
  /** The segment started while Jarvis spoke. */
  overJarvis: boolean
}

export interface DetectorOptions {
  /** This much quiet ends an utterance. */
  endMs?: number
  /** Safety stop for a mic stuck open. */
  maxMs?: number
  /** Speech before the trigger point that the caller keeps, so it counts toward the length. */
  preRollMs?: number
}

/** Evidence of speech that survives short dips between syllables: +20 ms per voiced frame, -10 ms per quiet one. */
function leaky() {
  let ms = 0
  let first = 0
  let quietRun = 0
  return {
    add(voiced: boolean, now: number): void {
      if (voiced) {
        if (ms === 0) first = now
        ms += FRAME_MS
        quietRun = 0
      } else {
        ms = Math.max(0, ms - FRAME_MS / 2)
        quietRun += FRAME_MS
        if (quietRun >= RESET_MS) ms = 0
      }
    },
    ms: (): number => ms,
    since: (now: number): number => now - first,
    clear(): void {
      ms = 0
      quietRun = 0
    }
  }
}

export function createDetector(opts: DetectorOptions = {}) {
  const endMs = opts.endMs ?? 2000
  const maxMs = opts.maxMs ?? 240_000
  const preFrames = Math.round((opts.preRollMs ?? 500) / FRAME_MS)

  let floor = 0.004
  let echo = ECHO_START
  let threshold = Math.max(MIN_LEVEL, floor * 3)
  const speech = leaky()
  const over = leaky()
  const after = leaky() // voiced evidence since Jarvis stopped; a lone blip must not confirm an echo segment
  const plays: { now: number; play: number }[] = []
  const queue: VadEvent[] = []
  let talking = false
  let quietMs = 0
  let utterMs = 0
  let idleFrames = 0
  let barged = false // the utterance in progress is the user's (a barge fired, or he spoke after Jarvis stopped)
  let tentative = false // it began while Jarvis spoke and is not yet known to be the user's
  let heldPeak = 0 // last non-zero playback peak of this speaking stretch, kept across gaps between sentences
  let bargeFired = false // one barge per time Jarvis speaks
  let wasSpeaking = false
  let lastSpokeAt = -Infinity
  const seg0 = (): SegmentStats => ({ gate: 0, playPeak: 0, overJarvis: false })
  let seg = seg0()

  function confirm(): void {
    barged = true
    if (tentative) {
      tentative = false
      queue.push({ type: 'confirm' })
    }
  }

  function step(f: Frame): VadEvent | null {
    const { level, play, now } = f
    // Jarvis's last word is still arriving (device latency, room) for a moment after he stops: count it as speaking.
    if (f.jarvisSpeaking) lastSpokeAt = now
    const jarvisSpeaking = f.jarvisSpeaking || now - lastSpokeAt < TAIL_MS
    // Playback peak of the last moments.
    plays.push({ now, play })
    while (plays.length && plays[0].now < now - PLAY_WINDOW_MS) plays.shift()
    const playPeak = plays.reduce((m, p) => Math.max(m, p.play), 0)

    if (jarvisSpeaking !== wasSpeaking) {
      over.clear()
      bargeFired = false
      heldPeak = 0
      wasSpeaking = jarvisSpeaking
    }

    // The maximum, not the latest: the 500 ms window drains to the fade-out of the last sentence, which would leave
    // the gate near 0 across a long gap.
    if (playPeak > 0) heldPeak = Math.max(heldPeak, playPeak)
    // The floor follows quiet stretches slowly, but never while Jarvis speaks: it would learn his echo. Steady noise
    // just above the floor makes it creep up until it counts as background.
    if (!talking && !jarvisSpeaking) {
      if (level < floor * 2) floor = Math.min(FLOOR_CAP, floor * 0.98 + level * 0.02)
      else floor = Math.min(FLOOR_CAP, floor * 1.002)
    }
    const base = Math.max(MIN_LEVEL, floor * 3)
    threshold = base

    let voiced = level > base
    let gate = 0
    if (jarvisSpeaking) {
      // In a gap between sentences the playback is 0 but Jarvis is still speaking: keep the last peak.
      gate = echo * (playPeak || heldPeak) * ECHO_MARGIN
      voiced = voiced && level > gate
      // No playback level seen yet in this stretch (or it cannot be read, e.g. the meter is not running): the gate
      // is 0 and Jarvis's own echo would pass it. Until a level is seen, ask for clearly more than the noise floor.
      if (heldPeak === 0) voiced = voiced && level > NO_PLAY_LEVEL
      // Learn how loud the echo is, as a slow average of mic level over the playback peak (the same quantity the
      // guard uses), while no interruption is building. Quick to rise, slow to fall.
      // Frames far above the echo are left out, so a quiet user just under the gate is not absorbed.
      if (over.ms() === 0 && playPeak > ECHO_LEARN_PLAY && level / playPeak < 2 * echo) {
        const ratio = level / playPeak
        echo += (ratio - echo) * (ratio > echo ? 0.05 : 0.01)
        echo = Math.min(ECHO_MAX, Math.max(ECHO_MIN, echo))
      }
      over.add(voiced, now)
      if (!bargeFired && over.ms() >= BARGE_MS) {
        bargeFired = true
        if (talking) confirm()
        else barged = true
        queue.push({ type: 'barge', bargeMs: over.since(now), level, play, echo })
      }
    }

    // Stats cover the speech that builds up to a segment and the segment itself; they restart when there is none.
    if (!talking && speech.ms() === 0) seg = seg0()
    seg.gate = Math.max(seg.gate, gate)
    seg.playPeak = Math.max(seg.playPeak, playPeak)

    if (!talking) {
      idleFrames = Math.min(idleFrames + 1, preFrames)
      speech.add(voiced, now)
      if (speech.ms() >= START_MS) {
        talking = true
        after.clear()
        seg.overJarvis = jarvisSpeaking
        quietMs = 0
        utterMs = idleFrames * FRAME_MS
        barged = bargeFired
        tentative = jarvisSpeaking && !barged
        queue.push(tentative ? { type: 'start', onsetMs: speech.since(now), tentative: true } : { type: 'start', onsetMs: speech.since(now) })
      }
    } else {
      utterMs += FRAME_MS
      // Lone blips after Jarvis stops are not speech for an unconfirmed segment: they must not keep it open.
      quietMs = voiced && !(tentative && !jarvisSpeaking) ? 0 : quietMs + FRAME_MS
      // Speech after Jarvis has stopped is the user's, whatever started the segment.
      if (jarvisSpeaking) after.clear()
      else {
        after.add(voiced, now)
        if (after.ms() >= START_MS) confirm()
      }
      if (quietMs >= endMs) {
        const echoOnly = tentative
        tentative = false
        talking = false
        speech.clear()
        idleFrames = 0
        queue.push({ type: 'end', ended: echoOnly ? 'echo' : 'quiet' })
      } else if (utterMs >= maxMs) {
        // The thought may go on: stay in the utterance, count again from here.
        utterMs = 0
        quietMs = 0
        queue.push({ type: 'end', ended: 'max length' })
      }
    }
    // A frame can raise two events (start and barge); the second is handed out on the next step.
    return queue.shift() ?? null
  }

  return {
    step,
    /** Forget any utterance in progress (the mic was muted). */
    reset(): void {
      talking = false
      speech.clear()
      over.clear()
      after.clear()
      bargeFired = false
      plays.length = 0
      tentative = false
      barged = false
      heldPeak = 0
      seg = seg0()
      lastSpokeAt = -Infinity
      queue.length = 0
      idleFrames = 0
      quietMs = 0
    },
    state: () => ({ floor, threshold, echo, ...seg })
  }
}
