// Only leads start at low priority: the real core with a stand-in session host (no claude, no PTY). Everything it
// reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const started: SessionSpec[] = []
  const create: typeof createHost = () => ({
    start: (spec) => {
      started.push(spec)
      sessions.set(spec.id, spec)
    },
    write: (id) => sessions.has(id),
    send: async (id) => sessions.has(id),
    stop: async (id) => void sessions.delete(id),
    running: (id) => sessions.has(id),
    list: () => [...sessions.values()],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  return { create, started }
}

test('leads start at low priority unless the profile says false; the Director and front voice never do', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-priority-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const names = ['One', 'Two']
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...names.map((n) => join(root, n))]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  const trusted = [repoDir, ...names.map((n) => join(root, n))]
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries(trusted.map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) }))
  for (const n of names) writeFileSync(join(mapDir, 'Projects', `${n}.md`), `---\nfolder: '${join(root, n)}'\n---\n\n# ${n}\n`)

  // The status service has no stop of its own: note every server that listens, to close them all at the end.
  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })

  const host = standInHost()
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24], remoteName: '', directorModel: 'fable' }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: host.create })
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })

  const lead = async (project: string): Promise<SessionSpec> => {
    const r = await core.startLead(project, 'A goal.', 'sonnet', { minutes: 10, tokens: 1000 })
    assert.ok(!('error' in r), JSON.stringify(r))
    return host.started.find((s) => s.id === r.id)!
  }
  assert.equal((await lead('One')).lowPriority, true, 'on when the setting is left out')
  profile.leadsLowPriority = false
  assert.equal((await lead('Two')).lowPriority, false)
  delete profile.leadsLowPriority

  assert.equal(core.startDirector(), null)
  profile.directorModel = 'auto'
  assert.equal(core.startDirector(), null)
  const own = host.started.filter((s) => !s.id.startsWith('lead-'))
  assert.equal(own.length, 2, 'the Director and the front voice')
  for (const s of own) assert.ok(!s.lowPriority, s.id)
})
