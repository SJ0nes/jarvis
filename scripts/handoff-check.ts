// Auto mode hand-off check (spends a little plan usage): the front voice should answer small talk itself and hand
// project work to the Director, which then answers. Prints each reply with who gave it and when.
// Run: node scripts/handoff-check.ts
import { join } from 'node:path'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { loadProfile } from '../src/main/profile.ts'
process.env.JARVIS_NO_BRIEF = '1' // test runs never write a morning brief

const repoDir = join(import.meta.dirname, '..')
const saved = loadProfile(join(process.env.APPDATA ?? '', 'jarvis'))
if (!saved) throw new Error('no profile')
const t0 = Date.now()
const at = (): string => `${((Date.now() - t0) / 1000).toFixed(1)}s`
const core = await createCore({ repoDir, dataDir: join(repoDir, 'spikes', 'work', 'handoff-data'), profile: { ...saved, directorModel: 'auto' }, remote: false }, (e: CoreEvent) => {
  if (e.kind === 'reply') console.log(at(), 'REPLY:', e.text)
  if (e.kind === 'log') console.log(at(), 'log:', e.text)
})
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
core.startDirector()
await wait(15000)
console.log(at(), 'ASK: Hi Jarvis, how are you?')
await core.tell('Hi Jarvis, how are you?')
await wait(10000)
console.log(at(), 'ASK: Plan with the Director how you would add a subtract function to the Jarvis project. Planning only, start nothing.')
await core.tell('Plan with the Director how you would add a subtract function to the Jarvis project. Planning only, do not start any lead.')
await wait(90000)
console.log(at(), 'sessions:', core.sessions().map((s) => `${s.id}:${s.model}:${s.status}`).join(', '))
await core.shutdown()
process.exit(0)
