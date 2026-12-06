// Where the time goes for a short spoken question (spends a little plan usage). Starts the Director headless with
// the saved profile, overridden by LAT_MODEL / LAT_EFFORT, asks "Hello, can you hear me?" three times (the first
// warms the cache), and times each step: typed into the Director, its turn starting (after prompt hooks), its reply
// written to the transcript, the turn reported done (after stop hooks), and the reply event the screen gets.
// Then times speech: Whisper on a rendered question, and each voice rendering the reply.
// Run: node scripts/latency.ts
import { join } from 'node:path'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { loadProfile } from '../src/main/profile.ts'
import { createListener, createVoices, speakSapi, whisperPython } from '../src/main/voice.ts'
process.env.JARVIS_NO_BRIEF = '1' // test runs never write a morning brief

const repoDir = join(import.meta.dirname, '..')
const saved = loadProfile(join(process.env.APPDATA ?? '', 'jarvis'))
if (!saved) throw new Error('no profile')
const profile = { ...saved, directorModel: process.env.LAT_MODEL ?? saved.directorModel, directorEffort: process.env.LAT_EFFORT ?? saved.directorEffort }
const marks: Record<string, number> = {}
const core = await createCore({ repoDir, dataDir: join(repoDir, 'spikes', 'work', 'latency-data'), profile, remote: false }, (e: CoreEvent) => {
  if (e.kind === 'status' && (e.id === 'director' || e.id === 'front')) marks[`status-${e.status}`] ??= Date.now()
  if (e.kind === 'reply') marks.reply ??= Date.now()
})
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
core.startDirector()
await wait(15000)
const rows: string[] = []
for (let i = 0; i < 3; i++) {
  for (const k of Object.keys(marks)) delete marks[k]
  const talker = core.sessions().some((x) => x.id === 'front') ? 'front' : 'director'
  const before = core.lastReplies(talker, 1)[0]
  const t0 = Date.now()
  await core.tell('Hello, can you hear me?')
  let written = 0
  while (Date.now() - t0 < 60000) {
    if (!written && core.lastReplies(talker, 1)[0] !== before) written = Date.now()
    if (marks.reply && written) break
    await wait(50)
  }
  const s = (t?: number): string => (t ? `${((t - t0) / 1000).toFixed(1)}s` : 'n/a')
  rows.push(`run ${i + 1}: turn starts ${s(marks['status-working'])} · reply written ${s(written)} · turn done ${s(marks['status-done'])} · screen gets reply ${s(marks.reply)}`)
  await wait(3000)
}
const reply = core.lastReplies(core.sessions().some((x) => x.id === 'front') ? 'front' : 'director', 1)[0] ?? 'Yes, I can hear you.'
await core.shutdown()

const py = whisperPython(repoDir)
const listener = createListener(repoDir, py)
const voices = createVoices(repoDir, py)
const question = await speakSapi('Hello, can you hear me?')
await listener.transcribe(question) // load the model, as the app does at start
let t = Date.now()
const heard = await listener.transcribe(question)
rows.push(`whisper (model loaded): ${((Date.now() - t) / 1000).toFixed(2)}s -> "${heard}"`)
for (const id of ['kokoro:bm_george', 'sapi:Microsoft Hazel Desktop']) {
  await voices.speak('Warm up.', id)
  t = Date.now()
  await voices.speak(reply, id)
  const whole = (Date.now() - t) / 1000
  const first = reply.split(/(?<=[.!?])\s/)[0]
  t = Date.now()
  await voices.speak(first, id)
  rows.push(`${id}: whole reply ${whole.toFixed(2)}s, first sentence ${((Date.now() - t) / 1000).toFixed(2)}s (${reply.length} chars)`)
}
listener.stop()
voices.stop()
console.log(`\n${profile.directorModel} / ${profile.directorEffort}\n${rows.join('\n')}\nreply: ${reply}`)
process.exit(0)
