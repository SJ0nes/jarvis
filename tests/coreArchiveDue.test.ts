// Whether the market archive runs by itself: not on a profile with nothing for it (no Trading 212 key, no
// archiveSymbols, no archive yet), and as before when any one of those is there. The real core on a weekday, with a
// stand-in fetch, so nothing goes out. No session is started.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { archiveDir } from '../src/main/archive.ts'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import { defaultProfile } from '../src/main/profile.ts'

/** Boots a core on a Monday noon, lets its checks tick, and returns what was fetched and whether an archive folder is there. */
async function archiveTick(t: TestContext, has: { key?: boolean; symbols?: string[]; archive?: boolean }): Promise<{ fetched: string[]; folder: boolean }> {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-archive-due-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects')]) mkdirSync(d, { recursive: true })
  // The archive check runs with the app, so autostart stays on; no brief and no post watcher.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_BRIEF: '1' })
  delete process.env.JARVIS_NO_AUTOSTART
  delete process.env.JARVIS_NO_ARCHIVE
  if (has.key) writeFileSync(join(dataDir, 'connectors.json'), JSON.stringify({ t212Key: 'k'.repeat(20) }))
  if (has.archive) mkdirSync(archiveDir(dataDir), { recursive: true })

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  const fetched: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown) => (fetched.push(String(url)), new Response('', { status: 404 })))
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-11-30T12:00:00Z') })

  const base = defaultProfile(dataDir, home)
  const profile = { ...base, name: 'Tester', mapDir, projectsRoot: root, remoteName: '', brief: { ...base.brief!, time: '00:00', timeZone: 'UTC' }, ...(has.symbols ? { archiveSymbols: has.symbols } : {}) }
  const core = await createCore({ repoDir, dataDir, profile, remote: false }, (_e: CoreEvent) => {})
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (let done = 0; done < 3 * 60_000; done += 500) {
    t.mock.timers.tick(500)
    await new Promise((r) => setImmediate(r))
  }
  return { fetched, folder: existsSync(archiveDir(dataDir)) }
}

test('no Trading 212 key, no archive symbols and no archive: the archive does not run', { timeout: 60_000 }, async (t) => {
  const r = await archiveTick(t, {})
  assert.deepEqual(r.fetched, [])
  assert.equal(r.folder, false)
})

const present: [string, Parameters<typeof archiveTick>[1]][] = [
  ['a Trading 212 key', { key: true }],
  ['archive symbols in the profile', { symbols: ['ZZZ'] }],
  ['an archive already there', { archive: true }]
]
for (const [what, has] of present) {
  test(`${what}: the archive runs by itself`, { timeout: 60_000 }, async (t) => {
    const r = await archiveTick(t, has)
    assert.ok(r.fetched.length > 0, 'something was fetched for the archive')
  })
}
