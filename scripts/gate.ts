// Phase 3 gate, without the window: start the Director, give it a small two-project goal, and stand in for the user
// by answering "no" to every question (never yes, so nothing on the always-ask list can run).
// Run: node scripts/gate.ts   (spends a little of the user's plan: one Fable Director and two Sonnet leads on the gate
// project, the second in a git worktree; the merge question it ends with is answered "no", so nothing merges)
// Uses the profile the app's first-run setup saved (JARVIS_USER_DATA or %APPDATA%/jarvis), but with a map of its own:
// a throwaway project made fresh in spikes/work/gate-project (git-ignored) and this repository itself. The throwaway
// project has its own .git, so this repository's folder trust does not cover it: run `claude` in it once and accept the
// trust dialog (the entry is keyed by path, so it should survive the remake). Logs, the map and approvals go to
// spikes/work/gate-data, never the real data folder.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { loadProfile } from '../src/main/profile.ts'
import { leadSessions, noLeadLine, untrustedLine } from './gate-checks.ts'
process.env.JARVIS_NO_BRIEF = '1' // test runs never write a morning brief

const repoDir = join(import.meta.dirname, '..')
const dataDir = join(repoDir, 'spikes', 'work', 'gate-data')
mkdirSync(dataDir, { recursive: true })
const logFile = join(dataDir, `gate-${Date.now()}.log`)
const lines: string[] = []
const say = (s: string): void => {
  const l = `${new Date().toLocaleTimeString('en-GB')} ${s}`
  lines.push(l)
  console.log(l)
  writeFileSync(logFile, lines.join('\n'))
}

const saved = loadProfile(process.env.JARVIS_USER_DATA ?? join(process.env.APPDATA ?? '', 'jarvis'))
if (!saved) throw new Error('No Jarvis profile yet: run the app once and finish the setup first.')

// The throwaway project: a fresh git repository with one module and its test.
const gateProject = join(repoDir, 'spikes', 'work', 'gate-project')
rmSync(gateProject, { recursive: true, force: true })
mkdirSync(join(gateProject, 'docs'), { recursive: true })
writeFileSync(join(gateProject, 'add.js'), `export const add = (a, b) => a + b
`)
writeFileSync(join(gateProject, 'add.test.js'), `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { add } from './add.js'

test('add', () => assert.equal(add(2, 3), 5))
`)
writeFileSync(join(gateProject, 'package.json'), JSON.stringify({ name: 'gate-project', type: 'module', scripts: { test: 'node --test' } }, null, 2))
writeFileSync(join(gateProject, 'docs', 'progress.md'), `# Progress
`)
execFileSync('git', ['init', '-q'], { cwd: gateProject })
execFileSync('git', ['add', '.'], { cwd: gateProject })
execFileSync('git', ['commit', '-qm', 'Start the gate project'], { cwd: gateProject })

// Without trust no lead can start, so stop before any session spends plan usage.
const untrusted = untrustedLine(gateProject)
if (untrusted) {
  say(untrusted)
  process.exit(1)
}

// Its own map: the throwaway project and this repository.
const mapDir = join(dataDir, 'map')
rmSync(mapDir, { recursive: true, force: true })
mkdirSync(join(mapDir, 'Projects'), { recursive: true })
const note = (folder: string, what: string): string => `---
type: project
folder: '${folder}'
status: active
progress: "docs/progress.md"
live_users: no
---

# Note

${what}
`
writeFileSync(join(mapDir, 'Projects', 'Gate scratch.md'), note(gateProject, 'Throwaway project for the gate test.'))
writeFileSync(join(mapDir, 'Projects', 'Jarvis.md'), note(repoDir, 'This app.'))
const profile = { ...saved, mapDir, vaults: [], directorMerges: false }

const asked: string[] = []
const core = await createCore({ repoDir, dataDir, profile, remote: false, askTimeoutMs: 120_000 }, (e: CoreEvent) => {
  if (e.kind === 'status') say(`[status] ${e.name}: ${e.status}${e.message ? ` (${e.message})` : ''}`)
  else if (e.kind === 'log') say(`[log] ${e.text}`)
  else if (e.kind === 'exit') say(`[exit] ${e.id} ${e.code}`)
  else if (e.kind === 'question') {
    asked.push(e.question)
    say(`[ASK USER] ${e.question} ${e.options.join(' / ')}`)
    setTimeout(() => core.answer(e.id, 'No, not now (automatic answer from the gate test)'), 3000)
  }
})

core.startDirector()
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
await wait(25_000)
await core.tell(
  process.env.GATE_TASK ??
    'This is a test from the user. Start two leads on project "Gate scratch", both on sonnet, at the same time, so the second ' +
      'runs in its own worktree. Lead one (touches multiply.js, multiply.test.js): add multiply.js exporting multiply(a, b) and a ' +
      'node:test test for it, run the tests, commit both files locally. Lead two (touches subtract.js, subtract.test.js): the same ' +
      'for subtract(a, b) in subtract.js. When both report done, ask me with merge_lead to merge the worktree lead\'s branch. ' +
      'Tell me when both are done and what I answered.'
)

const toldAt = Date.now()
const deadline = toldAt + 25 * 60_000
let leadSeen = false
let noLead: string | null = null
while (Date.now() < deadline) {
  await wait(10_000)
  const s = core.sessions()
  const leads = leadSessions(s)
  leadSeen ||= leads.length > 0
  noLead = noLeadLine(leadSeen, Date.now() - toldAt)
  if (noLead) {
    say(noLead)
    break
  }
  if (leads.length >= 2 && leads.every((l) => l.status === 'done' || l.status === 'idle') && s.find((x) => x.id === 'director')?.status === 'done') {
    await wait(60_000)
    if (core.sessions().every((x) => x.status === 'done' || x.status === 'idle')) break
  }
}

say(`[result] sessions: ${JSON.stringify(core.sessions())}`)
say(`[result] questions to the user: ${asked.length}: ${asked.join(' || ')}`)
say(`[result] director said: ${core.lastReplies('director', 2).join(' || ')}`)
say(`[result] usage: ${core.usage()}`)
await core.shutdown()
say('[result] shut down')
process.exit(noLead ? 1 : 0)
