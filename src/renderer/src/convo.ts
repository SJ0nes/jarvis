// Hands-free conversation, like a phone call: once on, the mic stays open and a simple voice-activity detector
// decides when the user starts and stops talking (a short silence ends the turn). While Jarvis speaks, only
// clearly louder speech counts, so the user can interrupt but Jarvis's own voice from the speakers mostly does not.
import { chosenInput, playLevel, setLevel } from './audio'
import { createDetector, FRAME_MS } from './vad'
import { SEGMENT_QUIET_MS } from './turns'

export interface ConvoHandlers {
  /** A finished utterance, as a mono WAV at the device's rate. `info.capped`: the safety stop split it, more follows. */
  onUtterance(wav: ArrayBuffer, info: UtteranceInfo): void
  /** Every utterance that ended, kept or dropped, with how it sounded (for the local voice log; no audio). */
  onVoice?(info: UtteranceInfo): void
  /** The user started talking while Jarvis was speaking. */
  onBargeIn(): void
  /** How an interruption sounded (numbers only, for the local voice log). */
  onBarge?(info: BargeInfo): void
  /** The mic's own settings once per conversation start (numbers and flags only, for the local voice log). */
  onMic?(info: MicInfo): void
  /** Speech started or stopped (for the orb and sound cues). */
  onSpeaking(on: boolean): void
  /** Whether Jarvis is speaking right now. */
  jarvisSpeaking(): boolean
  /** The user muted the mic: frames are dropped until unmuted. */
  micMuted(): boolean
  /** The mic went away (unplugged, or taken by the system). */
  onMicLost?(): void
}

/** How one utterance sounded and why it ended. */
export interface UtteranceInfo {
  id: number
  startedAt: number
  endedAt: number
  peak: number
  mean: number
  floor: number
  threshold: number
  ended: 'quiet' | 'max length' | 'muted' | 'too short' | 'echo'
  capped: boolean
  /** How long the speech had been going on when it was noticed. */
  onsetMs: number
  /** Highest echo gate during the segment, the echo estimate at its end, and the highest playback peak. */
  gate: number
  echo: number
  playPeak: number
  /** It started while Jarvis was speaking. */
  overJarvis: boolean
}

export interface BargeInfo { bargeMs: number; level: number; play: number; echo: number }

export interface MicInfo {
  echoCancellation?: boolean
  echoCancellationType?: string
  autoGainControl?: boolean
  noiseSuppression?: boolean
  sampleRate?: number
}

// A fragment closes after this much quiet and is transcribed; whether the turn is over is then decided by its
// words and the pause setting (turns.ts), so a thinking pause no longer ends a turn on silence alone.
const END_MS = SEGMENT_QUIET_MS
const PRE_ROLL_MS = 500 // speech before the trigger point, so a quiet first word is kept
// Only a safety stop for a mic stuck open or constant noise. It never splits a thought: listening carries on and
// the next segment is joined to this one into a single turn.
const MAX_MS = 240_000

function rms(x: Float32Array): number {
  let s = 0
  for (const v of x) s += v * v
  return Math.sqrt(s / x.length)
}

function wav(samples: Float32Array, rate: number): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2)
  const v = new DataView(buf)
  const str = (o: number, t: string): void => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data')
  v.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true))
  return buf
}

/** Opens the mic and listens until the returned stop function is called. */
export async function startConversation(h: ConvoHandlers): Promise<() => void> {
  const id = chosenInput()
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: id ? { exact: id } : undefined, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  })
  const settings = stream.getAudioTracks()[0]?.getSettings() as (MediaTrackSettings & { echoCancellationType?: string }) | undefined
  if (settings) h.onMic?.({ echoCancellation: typeof settings.echoCancellation === 'boolean' ? settings.echoCancellation : undefined, echoCancellationType: settings.echoCancellationType, autoGainControl: settings.autoGainControl, noiseSuppression: settings.noiseSuppression, sampleRate: settings.sampleRate })
  for (const track of stream.getTracks()) track.addEventListener('ended', () => h.onMicLost?.())
  const ac = new AudioContext()
  const src = ac.createMediaStreamSource(stream)
  const frame = Math.round((ac.sampleRate * FRAME_MS) / 1000)
  const proc = ac.createScriptProcessor(1024, 1, 1)
  src.connect(proc)
  proc.connect(ac.destination)

  let pending = new Float32Array(0)
  const preRoll: Float32Array[] = []
  const preFrames = PRE_ROLL_MS / FRAME_MS
  const det = createDetector({ endMs: END_MS, maxMs: MAX_MS, preRollMs: PRE_ROLL_MS })
  let talking = false
  let spoke = false // onSpeaking(true) was sent for the utterance in progress
  let utter: Float32Array[] = []
  let nextId = 0
  let startedAt = 0
  let onsetMs = 0
  let clock = 0 // frame time, so a burst of frames in one audio callback still counts 20 ms each

  const finish = (ended: UtteranceInfo['ended']): void => {
    const capped = ended === 'max length'
    // At the safety stop the user may still be talking: keep listening so the thought continues.
    talking = capped
    // A segment never confirmed as the user's (Jarvis's echo) never said speech began, so it does not say it ended.
    const confirmed = spoke // only a segment confirmed as the user's may be delivered
    if (!capped && spoke) h.onSpeaking(false)
    if (!capped) spoke = false
    const frames = utter
    const total = utter.reduce((n, c) => n + c.length, 0)
    const all = new Float32Array(total)
    let o = 0
    for (const c of utter) {
      all.set(c, o)
      o += c.length
    }
    utter = []
    const levels = frames.map(rms)
    const st = det.state()
    const long = total / ac.sampleRate > 0.45
    const info: UtteranceInfo = {
      id: ++nextId, startedAt, endedAt: Date.now(),
      peak: levels.reduce((m, v) => Math.max(m, v), 0),
      mean: levels.length ? levels.reduce((a, v) => a + v, 0) / levels.length : 0,
      floor: st.floor, threshold: st.threshold, ended: long || ended === 'echo' ? ended : 'too short', capped, onsetMs,
      gate: st.gate, echo: st.echo, playPeak: st.playPeak, overJarvis: st.overJarvis
    }
    h.onVoice?.(info)
    if (capped) startedAt = Date.now()
    if (long && ended !== 'echo' && confirmed) h.onUtterance(wav(all, ac.sampleRate), info)
  }

  const tracks = stream.getAudioTracks()
  const onFrame = (f: Float32Array): void => {
    // Muted means no audio is taken from the mic at all, not just ignored.
    const muted = h.micMuted()
    for (const t of tracks) if (t.enabled === muted) t.enabled = !muted
    if (muted) {
      setLevel(0)
      if (talking) finish('muted')
      det.reset()
      preRoll.length = 0
      utter = []
      return
    }
    const level = rms(f)
    setLevel(Math.min(1, level * 4))
    if (talking) utter.push(f)
    else {
      preRoll.push(f)
      if (preRoll.length > preFrames) preRoll.shift()
    }
    const ev = det.step({ level, play: playLevel(), jarvisSpeaking: h.jarvisSpeaking(), now: (clock += FRAME_MS) })
    if (!ev) return
    if (ev.type === 'barge') {
      h.onBargeIn()
      h.onBarge?.({ bargeMs: ev.bargeMs, level: ev.level, play: ev.play, echo: ev.echo })
    } else if (ev.type === 'start') {
      talking = true
      onsetMs = ev.onsetMs
      utter = [...preRoll]
      startedAt = Date.now() - utter.length * FRAME_MS
      preRoll.length = 0
      // Buffering begins at once, but while Jarvis speaks the screen is told only when it is known to be the user.
      if (!ev.tentative) {
        spoke = true
        h.onSpeaking(true)
      }
    } else if (ev.type === 'confirm') {
      spoke = true
      h.onSpeaking(true)
    } else finish(ev.ended)
  }

  proc.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0)
    const joined = new Float32Array(pending.length + input.length)
    joined.set(pending)
    joined.set(input, pending.length)
    let i = 0
    for (; i + frame <= joined.length; i += frame) onFrame(joined.slice(i, i + frame))
    pending = joined.slice(i)
  }

  return () => {
    proc.onaudioprocess = null
    proc.disconnect()
    src.disconnect()
    stream.getTracks().forEach((t) => t.stop())
    void ac.close()
    setLevel(0)
  }
}

/** Soft cues: a rising pair when listening starts, one low tick when a turn is heard, a falling pair at the end. */
let cueCtx: AudioContext | null = null
export function cue(kind: 'listening' | 'heard' | 'off' | 'tick'): void {
  cueCtx ??= new AudioContext()
  const ac = cueCtx
  const notes = { listening: [660, 880], heard: [520], off: [660, 440], tick: [1320] }[kind]
  const peak = kind === 'tick' ? 0.018 : 0.07
  notes.forEach((hz, i) => {
    const t = ac.currentTime + i * 0.11
    const o = ac.createOscillator()
    const g = ac.createGain()
    o.type = 'sine'
    o.frequency.value = hz
    g.gain.setValueAtTime(0, t)
    g.gain.linearRampToValueAtTime(peak, t + 0.015)
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16)
    o.connect(g)
    g.connect(ac.destination)
    o.start(t)
    o.stop(t + 0.18)
  })
}
