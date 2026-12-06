// Sound in the window: plays Jarvis's spoken replies through an analyser (so the orb follows the real loudness)
// and records push-to-talk as a mono WAV for local Whisper, with a live level for the orb. The chosen input and
// output devices are kept in this computer's local storage (Settings).

let ctx: AudioContext | null = null
let sinkSet = ''

const KEYS = { input: 'jarvis.audio.input', output: 'jarvis.audio.output' }
export const chosenInput = (): string => localStorage.getItem(KEYS.input) ?? ''
export const chosenOutput = (): string => localStorage.getItem(KEYS.output) ?? ''
export const chooseInput = (id: string): void => localStorage.setItem(KEYS.input, id)
export const chooseOutput = (id: string): void => localStorage.setItem(KEYS.output, id)

async function audio(): Promise<AudioContext> {
  ctx ??= new AudioContext()
  const want = chosenOutput()
  const withSink = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> }
  if (want !== sinkSet && withSink.setSinkId) {
    try {
      await withSink.setSinkId(want)
      sinkSet = want
    } catch {
      /* the device has gone: keep the current one */
    }
  }
  if (ctx.state === 'suspended') await ctx.resume()
  return ctx
}

let level = 0
let peak = 0
let playAnalyser: AnalyserNode | null = null
let playData: Float32Array<ArrayBuffer> | null = null
/**
 * Raw RMS of the reply playing right now (not smoothed, not mixed into soundLevel); 0 when nothing plays. Read from
 * the analyser on every call, not from the orb's rAF tick, which stops while the window is hidden or minimised.
 */
export const playLevel = (): number => {
  if (!playAnalyser || !playData) return 0
  playAnalyser.getFloatTimeDomainData(playData)
  let sum = 0
  for (const v of playData) sum += v * v
  return Math.sqrt(sum / playData.length)
}
/** The current sound level, 0 to 1: Jarvis speaking or the user talking. */
export const soundLevel = (): number => level
/** Set by the conversation listener while it has the mic. */
export const setLevel = (v: number): void => {
  level += (v - level) * 0.35
}

function meter(analyser: AnalyserNode): () => void {
  const data = new Uint8Array(analyser.fftSize)
  let raf = 0
  const tick = (): void => {
    analyser.getByteTimeDomainData(data)
    let sum = 0
    for (const v of data) sum += ((v - 128) / 128) ** 2
    const rms = Math.sqrt(sum / data.length)
    level += (Math.min(1, rms * 4) - level) * 0.35
    peak = Math.max(peak, level)
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)
  return () => {
    cancelAnimationFrame(raf)
    level = 0
  }
}

let current: AudioBufferSourceNode | null = null

/** Plays a WAV on the chosen output; resolves when it ends or is stopped. */
export async function play(wav: ArrayBuffer): Promise<void> {
  stopPlaying()
  const ac = await audio()
  const buf = await ac.decodeAudioData(wav.slice(0))
  const src = ac.createBufferSource()
  const analyser = ac.createAnalyser()
  analyser.fftSize = 1024
  src.buffer = buf
  src.connect(analyser)
  analyser.connect(ac.destination)
  current = src
  const stopMeter = meter(analyser)
  playAnalyser = analyser
  playData = new Float32Array(analyser.fftSize)
  await new Promise<void>((resolve) => {
    src.onended = () => resolve()
    src.start()
  })
  stopMeter()
  if (playAnalyser === analyser) clearPlayAnalyser()
  if (current === src) current = null
}

function clearPlayAnalyser(): void {
  playAnalyser = null
  playData = null
}

export function stopPlaying(): void {
  clearPlayAnalyser()
  try {
    current?.stop()
  } catch {
    /* already ended */
  }
  current = null
}

function encodeWav(samples: Float32Array, rate: number): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2)
  const v = new DataView(buf)
  const str = (o: number, s: string): void => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data')
  v.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true))
  return buf
}

export interface Recording {
  wav: ArrayBuffer
  seconds: number
  /** Loudest level heard, 0 to 1; near 0 means the input device heard nothing. */
  peak: number
}

/**
 * Starts recording from the chosen microphone; the returned function stops and gives a mono WAV at the device's
 * own rate (Whisper's side resamples). Throws with the browser's reason when the mic cannot be opened.
 */
export async function record(): Promise<() => Promise<Recording>> {
  const id = chosenInput()
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { deviceId: id ? { exact: id } : undefined, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  })
  const ac = new AudioContext()
  const src = ac.createMediaStreamSource(stream)
  const analyser = ac.createAnalyser()
  analyser.fftSize = 1024
  // ScriptProcessor is deprecated but needs no extra module file, which keeps the page's CSP simple.
  const proc = ac.createScriptProcessor(4096, 1, 1)
  const chunks: Float32Array[] = []
  proc.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)))
  src.connect(analyser)
  src.connect(proc)
  proc.connect(ac.destination)
  peak = 0
  const stopMeter = meter(analyser)
  return async () => {
    const heard = peak
    stopMeter()
    proc.disconnect()
    src.disconnect()
    stream.getTracks().forEach((t) => t.stop())
    const rate = ac.sampleRate
    await ac.close()
    const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0))
    let o = 0
    for (const c of chunks) {
      all.set(c, o)
      o += c.length
    }
    return { wav: encodeWav(all, rate), seconds: all.length / rate, peak: heard }
  }
}

export interface Device { id: string; label: string }

/** Microphones and speakers; labels show once the mic has been allowed. */
export async function devices(): Promise<{ inputs: Device[]; outputs: Device[] }> {
  const all = await navigator.mediaDevices.enumerateDevices()
  const pick = (kind: MediaDeviceKind): Device[] =>
    all.filter((d) => d.kind === kind && d.deviceId !== 'communications').map((d) => ({ id: d.deviceId === 'default' ? '' : d.deviceId, label: d.label || (kind === 'audioinput' ? 'Microphone' : 'Speaker') }))
  return { inputs: pick('audioinput'), outputs: pick('audiooutput') }
}

/** Plain words for why the mic could not be used. */
export function micProblem(e: unknown): string {
  const name = (e as { name?: string })?.name ?? ''
  if (name === 'NotAllowedError') return 'Jarvis was not allowed to use the microphone.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'That microphone was not found. Pick another in Settings.'
  if (name === 'NotReadableError') return 'The microphone is busy in another app.'
  return `The microphone could not be opened (${name || String(e)}).`
}
