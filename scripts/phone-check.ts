// Checks the phone path without a phone: starts the front voice (Sonnet, low effort) on a throwaway data folder with
// two inbox items, types messages straight into its terminal as Remote Control would (so Jarvis did not send them),
// and checks that the replies are marked for the phone (not spoken), read as text, that a decision clears an item,
// and that a message from the desk afterwards is spoken again.
// Run: node scripts/phone-check.ts   (spends a little of the plan: a few Sonnet turns)
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { loadProfile } from '../src/main/profile.ts'
process.env.JARVIS_NO_BRIEF = '1' // test runs never write a morning brief

const repoDir = join(import.meta.dirname, '..')
const dataDir = join(repoDir, 'spikes', 'work', 'phone-data')
rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })
const saved = loadProfile(process.env.JARVIS_USER_DATA ?? join(process.env.APPDATA ?? '', 'jarvis'))
if (!saved) throw new Error('No Jarvis profile yet.')
const now = Date.now()
writeFileSync(join(dataDir, 'inbox.json'), JSON.stringify([
  { id: 'q1', kind: 'question', from: 'Director', question: 'Keep or discard the old agent worktree?', options: ['Keep it', 'Discard it'], project: 'Blog', urgency: 'soon', default: null, deadline: null, askedAt: now - 60_000 },
  { id: 'q2', kind: 'report', from: 'Director', question: 'Two mockups are ready for sign-off.', options: ['Approve', 'Reject'], project: 'Recipe app', urgency: 'whenever', default: null, deadline: null, askedAt: now - 30_000 }
]))

const replies: { text: string; silent?: boolean }[] = []
const core = await createCore({ repoDir, dataDir, profile: { ...saved, directorModel: 'auto', vaults: [] }, remote: false }, (e: CoreEvent) => {
  if (e.kind === 'reply') {
    replies.push({ text: e.text, silent: e.silent })
    console.log(`[reply${e.silent ? ', to the phone' : ''}] ${e.text}\n`)
  }
})
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const replyAfter = async (n: number, ms = 90_000): Promise<void> => {
  const end = Date.now() + ms
  while (replies.length <= n && Date.now() < end) await wait(500)
}

core.startDirector()
await wait(20_000)
// Typed straight into the terminal, as a message from the Claude app arrives.
await core.host.send('front', 'Run me through what needs my attention')
await replyAfter(0)
await core.host.send('front', 'Approve the Recipe app one')
await replyAfter(1)
// Back at the desk: this reply is spoken.
await core.tell('How many things are left?')
await replyAfter(2)
const left = core.questions()
console.log(`[result] phone replies: ${replies.slice(0, 2).every((r) => r.silent)}, desk reply spoken: ${replies[2] ? !replies[2].silent : 'no reply'}`)
console.log(`[result] inbox left: ${left.map((q) => `${q.id} ${q.project}`).join(', ') || 'empty'}`)
await core.shutdown()
process.exit(0)
