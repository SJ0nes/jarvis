// Only leads get the test queue: the real core with a stand-in session host (no claude, no PTY), reading each
// session's settings file. Everything it reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost } from '../src/main/host.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

type Settings = { env: Record<string, string>; hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } }

test('leads get the heavy-run cap and its hook (2 unless set, none at 0); the Director and front voice never do', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-heavy-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  const names = ['One', 'Two', 'Three', 'Four']
  for (const d of [home, dataDir, join(mapDir, 'Projects'), ...names.map((n) => join(root, n))]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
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

  const files = new Map<string, string>()
  const create: typeof createHost = () => ({
    start: (spec, args) => void files.set(spec.id, args![args!.indexOf('--settings') + 1]),
    write: (id) => files.has(id),
    send: async (id) => files.has(id),
    stop: async (id) => void files.delete(id),
    running: (id) => files.has(id),
    list: () => [],
    pid: () => null,
    jobs: () => [],
    output: () => '',
    mark: () => 0,
    since: () => '',
    exited: () => null
  })
  const profile: Profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24], remoteName: '', directorModel: 'fable' }
  const core = await createCore({ repoDir, dataDir, profile, remote: false, createHost: create })
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })

  const settings = (id: string): Settings => JSON.parse(readFileSync(files.get(id)!, 'utf8')) as Settings
  const command = `node "${join(repoDir, 'hooks', 'slot.mjs').replace(/\\/g, '/')}" --hook`
  const slotHooks = (s: Settings) => s.hooks.PreToolUse.filter((h) => h.hooks.some((x) => x.command === command))
  const lead = async (project: string): Promise<Settings> => {
    const r = await core.startLead(project, 'A goal.', 'sonnet', { minutes: 10, tokens: 1000 })
    assert.ok(!('error' in r), JSON.stringify(r))
    return settings(r.id)
  }

  const one = await lead('One')
  assert.equal(one.env.JARVIS_HEAVY_RUNS, '2')
  assert.deepEqual(slotHooks(one).map((h) => h.matcher), ['Bash|PowerShell'])
  profile.heavyRuns = 3
  assert.equal((await lead('Two')).env.JARVIS_HEAVY_RUNS, '3')
  profile.heavyRuns = 0
  const off = await lead('Three')
  assert.equal(off.env.JARVIS_HEAVY_RUNS, undefined)
  assert.equal(slotHooks(off).length, 0)
  // A value that is not a number (a hand-edited profile) means the default, not off.
  profile.heavyRuns = 'two' as unknown as number
  assert.equal((await lead('Four')).env.JARVIS_HEAVY_RUNS, '2')
  delete profile.heavyRuns

  assert.equal(core.startDirector(), null)
  profile.directorModel = 'auto'
  assert.equal(core.startDirector(), null)
  const own = [...files.keys()].filter((id) => !id.startsWith('lead-'))
  assert.equal(own.length, 2, 'the Director and the front voice')
  for (const id of own) {
    assert.equal(settings(id).env.JARVIS_HEAVY_RUNS, undefined, id)
    assert.equal(slotHooks(settings(id)).length, 0, id)
  }
})
