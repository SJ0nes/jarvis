// Debug: start the Director headless with the saved profile, send one message, and print its terminal screen and
// the core's events, to see why a reply does not arrive. Run: node scripts/director-debug.ts
import { join } from 'node:path'
import { createCore } from '../src/main/core.ts'
import { loadProfile } from '../src/main/profile.ts'
process.env.JARVIS_NO_BRIEF = '1' // test runs never write a morning brief

const repoDir = join(import.meta.dirname, '..')
const profile = loadProfile(join(process.env.APPDATA ?? '', 'jarvis'))
if (!profile) throw new Error('no profile')
const core = await createCore({ repoDir, dataDir: join(repoDir, 'spikes', 'work', 'debug-data'), profile, remote: false }, (e) =>
  console.log(new Date().toLocaleTimeString('en-GB'), JSON.stringify(e).slice(0, 300))
)
// oxlint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\s+/g, ' ')
core.startDirector()
await new Promise((r) => setTimeout(r, 20000))
console.log('SCREEN AFTER START:', plain(core.host.output('director')).slice(-1500))
await core.tell('Introduce yourself in one short sentence, without using any tools.')
await new Promise((r) => setTimeout(r, 30000))
console.log('TRANSCRIPT:', core.lastReplies('director', 1))
console.log('SCREEN AFTER TELL:', plain(core.host.output('director')).slice(-2500))
await core.shutdown()
process.exit(0)
