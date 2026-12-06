// A small local log of how each spoken turn sounded and what became of it, to find out why turns were cut off.
// Numbers and reasons only: no audio and no words. It lives in the user's profile folder and is capped in size.
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'

export const VOICE_LOG_MAX = 200_000

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100000) / 100000 : undefined)
const word = (v: unknown, max = 40): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)

/** Keeps only the known fields of an entry from the screen. */
export function cleanVoiceEntry(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const kind = r.kind === 'utterance' || r.kind === 'turn' || r.kind === 'barge' || r.kind === 'mic' ? r.kind : null
  if (!kind) return null
  const ids = Array.isArray(r.ids) ? r.ids.filter((n): n is number => typeof n === 'number').slice(0, 20) : undefined
  const out: Record<string, unknown> = {
    kind, at: new Date().toISOString(), id: num(r.id), ids,
    start: num(r.start), end: num(r.end), peak: num(r.peak), mean: num(r.mean), floor: num(r.floor), threshold: num(r.threshold),
    ended: word(r.ended), action: word(r.action), why: word(r.why, 80), parts: num(r.parts), words: num(r.words), held: typeof r.held === 'boolean' ? r.held : undefined,
    onsetMs: num(r.onsetMs), bargeMs: num(r.bargeMs), level: num(r.level), play: num(r.play), echo: num(r.echo), gate: num(r.gate), playPeak: num(r.playPeak), overJarvis: bool(r.overJarvis),
    echoCancellation: bool(r.echoCancellation), echoCancellationType: word(r.echoCancellationType), autoGainControl: bool(r.autoGainControl),
    noiseSuppression: bool(r.noiseSuppression), sampleRate: num(r.sampleRate)
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
  return out
}

/** Adds one entry; past `max` bytes the oldest half of the lines is dropped. */
export function appendVoiceLog(file: string, raw: unknown, max = VOICE_LOG_MAX): void {
  const entry = cleanVoiceEntry(raw)
  if (!entry) return
  appendFileSync(file, JSON.stringify(entry) + '\n')
  if (existsSync(file) && statSync(file).size > max) {
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n')
  }
}
