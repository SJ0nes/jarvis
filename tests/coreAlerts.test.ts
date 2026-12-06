// A timed alert and a plan notice whose Discord send fails: the real core and its real Director tools, with a stand-in
// discordSend that refuses. With Discord set up in the profile the desk must get the failure line, the inbox an item
// and the log a line. With Discord never set up, only the notice itself shows, and nothing claims it was sent.
// No session is started. Time is moved with node's mocked clock (setTimeout, setInterval, Date), which the alert
// store's tick runs on.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore, type CoreEvent } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import { defaultProfile, type Profile } from '../src/main/profile.ts'

/** Sets an alert, lets it fire, then opens and ends a run (a notice told to the user), and returns all that came out. */
async function failingSends(t: TestContext, discord: Profile['discord']) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-alerts-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const demoDir = join(root, 'demo')
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  for (const d of [home, dataDir, join(mapDir, 'Projects'), demoDir]) mkdirSync(d, { recursive: true })
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${demoDir}'\n---\n\n# Demo\n`)
  // Alerts start with the app, so autostart stays on; no brief, no post watcher and no archive.
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_BRIEF: '1', JARVIS_NO_ARCHIVE: '1' })
  delete process.env.JARVIS_NO_AUTOSTART

  const servers = new Set<Server>()
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.add(this)
    return Reflect.apply(listen, this, args) as Server
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const advance = async (ms: number): Promise<void> => {
    for (let done = 0; done < ms; done += 500) {
      t.mock.timers.tick(500)
      await new Promise((r) => setImmediate(r))
    }
  }

  const sentToDiscord: string[] = []
  const events: CoreEvent[] = []
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '', directorModel: 'fable' as const, ...(discord ? { discord } : {}) }
  const core = await createCore(
    {
      repoDir,
      dataDir,
      profile,
      remote: false,
      discordSend: async (line) => (sentToDiscord.push(line), { ok: false, reason: 'Discord is switched off.' }),
      discordStatus: () => ({ state: 'off', reason: 'Discord is switched off.' })
    },
    (e) => void events.push(e)
  )
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await client.close()
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })
  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<string> => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text

  // A time about a minute and a half ahead, local, with its date so a midnight crossing still works.
  const at = new Date(Date.now() + 90_000)
  const p2 = (n: number): string => String(n).padStart(2, '0')
  const date = `${at.getFullYear()}-${p2(at.getMonth() + 1)}-${p2(at.getDate())}`
  const time = `${p2(at.getHours())}:${p2(at.getMinutes())}`
  const said = await tool('set_alert', { time, date, text: 'Stand up and stretch' })
  assert.match(said, /^Set a1 for /)

  await advance(3 * 60_000)

  await tool('run_save', { projects: [{ project: 'Demo', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [] }] })
  assert.match(await tool('run_start'), /open: Demo/)
  assert.match(await tool('run_end', { why: 'over' }), /run has ended/)
  await advance(1000)

  const replies = events.filter((e): e is Extract<CoreEvent, { kind: 'reply' }> => e.kind === 'reply').map((e) => e.text)
  const logs = events.filter((e): e is Extract<CoreEvent, { kind: 'log' }> => e.kind === 'log').map((e) => e.text)
  const filed = events.filter((e): e is Extract<CoreEvent, { kind: 'question' }> => e.kind === 'question')
  assert.ok(replies.some((r) => r.includes('Stand up and stretch')), 'the desk got the alert line')
  assert.ok(sentToDiscord.some((l) => l.includes('Stand up and stretch')))
  assert.ok(sentToDiscord.length > 1, 'the run notice was offered to Discord too')
  // Never claimed as sent, either way.
  assert.match(await tool('list_alerts'), /a1.*failed/s)
  return { said, replies, logs, filed }
}

for (const [what, discord] of [
  ['set up', { userId: '123456789012345678', enabled: true }],
  ['set up and then switched off', { userId: '123456789012345678', enabled: false }]
] as const) {
  test(`Discord ${what}: a failed send is said, filed and logged`, { timeout: 60_000 }, async (t) => {
    const r = await failingSends(t, discord)
    assert.match(r.said, /It goes to Discord and the desk at that time\. Discord now: Discord is switched off\./)
    assert.ok(r.replies.includes('That alert did not reach your phone: Discord is switched off.'), 'the desk got the failure line')
    assert.ok(r.filed.some((q) => q.from === 'alerts' && q.question === 'Alert not sent'), 'an inbox item was filed')
    assert.ok(r.logs.includes('That plan notice did not reach Discord: Discord is switched off.'))
  })
}

for (const [what, discord] of [
  ['never set up', undefined],
  ['left off with no user ID', { enabled: false }]
] as const) {
  test(`Discord ${what}: the notices show on the desk and no delivery failure is reported`, { timeout: 60_000 }, async (t) => {
    const r = await failingSends(t, discord)
    assert.match(r.said, /It shows on the desk at that time\. Discord is not set up, so nothing goes to the phone\.$/)
    assert.deepEqual(r.replies.filter((l) => /did not reach/.test(l)), [])
    assert.deepEqual(r.logs.filter((l) => /did not reach/.test(l)), [])
    assert.ok(!r.filed.some((q) => q.from === 'alerts'), 'nothing filed for the alert')
  })
}
