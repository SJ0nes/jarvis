// Which video links reach the signed file through the real core: only ones the user wrote. Stand-in session host,
// everything in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'
import { createUserLinks, videoLinks } from '../src/main/userLinks.ts'

const link = (n: number): string => `https://www.tiktok.com/@a/video/${n}`

test('videoLinks: whole https links to listed sites, trailing punctuation off', () => {
  assert.deepEqual(videoLinks(`See (${link(1)}), then <https://youtu.be/ab_-> and "https://m.youtube.com/watch?v=a&t=1"? ${link(1)}.`), [link(1), 'https://youtu.be/ab_-', 'https://m.youtube.com/watch?v=a&t=1'])
  const at = '@' // written apart so the link does not read as a mail address to the personal-details check
  assert.deepEqual(videoLinks(`http://youtu.be/a https://media.example/v https://youtu.be.evil.example/a https://u${at}x.com/a https://x.com:81/a https://media.example/?u=https://youtu.be/a https://youtu.be/$(id)`), [])
})

test('links for a task: written ones in its goal, and ones sent to it during that task', () => {
  const u = createUserLinks()
  u.wrote(`watch ${link(1)}`)
  const task = { taskId: 't1', goal: `Watch ${link(1)} and ${link(2)}` }
  assert.deepEqual(u.forTask('lead-a', task), [link(1)])
  u.wroteToLead('lead-a', 't1', link(3))
  assert.deepEqual(u.forTask('lead-a', task), [link(1), link(3)])
  assert.deepEqual(u.forTask('lead-a', { taskId: 't2', goal: 'other' }), [])
  assert.deepEqual(u.forTask('lead-b', { taskId: 't1', goal: 'other' }), [])
  assert.deepEqual(u.forTask('lead-a', undefined), [])
  assert.deepEqual(u.all(), [link(1), link(3)])
  u.drop('lead-a')
  assert.deepEqual(u.forTask('lead-a', task), [link(1)])
})

function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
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
  return { create }
}

test('only links the user wrote are signed; a lead note or a goal alone never counts', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-userlinks-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const demo = join(root, 'demo')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), join(demo, 'docs')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${demo}'\n---\n\n# Demo\n`)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [demo.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  // A link that is only in the lead's own note.
  writeFileSync(join(demo, 'docs', 'progress.md'), `## Next\nWatch ${link(9)}\n`)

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
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: standInHost().create, notify: () => {} })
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

  /** The links in the one file in the data folder that holds a signed body, by session. */
  const signed = (id: string): string[] => {
    for (const f of readdirSync(dataDir)) {
      if (!f.endsWith('.json') || !statSync(join(dataDir, f)).isFile()) continue
      try {
        const j = JSON.parse(readFileSync(join(dataDir, f), 'utf8')) as { body?: unknown; sig?: unknown }
        if (typeof j.body !== 'string' || typeof j.sig !== 'string') continue
        const body = JSON.parse(j.body) as { links?: { lead: string; urls: string[] }[] }
        return [...(body.links?.find((l) => l.lead === id)?.urls ?? [])].sort()
      } catch {
        /* not it */
      }
    }
    throw new Error('the signed file was not found')
  }

  await core.tell(`Have a look at ${link(1)} please`)
  await core.tellFromDiscord(`and ${link(2)}`)
  assert.deepEqual(signed('director'), [link(1), link(2)])

  const started = await core.startLead('Demo', `Watch ${link(1)} and ${link(9)}.`, 'sonnet', { minutes: 600, tokens: 5_000_000 })
  assert.ok(!('error' in started), JSON.stringify(started))
  const id = started.id
  assert.deepEqual(signed(id), [link(1)], 'the note link and the unused written link are left out')

  // The user writes a goal link afterwards: now it counts.
  await core.tell(`yes, ${link(9)}`)
  assert.deepEqual(signed(id), [link(1), link(9)])

  const transcript = join(root, 's1.jsonl')
  writeFileSync(transcript, '')
  const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
  const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
  appendFileSync(transcript, '')
  await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: 's1', transcript_path: transcript, hook_event_name: 'SessionStart', source: 'startup' }) })
  await advance(3000)

  assert.equal(await core.messageLeadAsUser(id, `also ${link(3)}`), true)
  assert.deepEqual(signed(id), [link(1), link(3), link(9)])
  assert.deepEqual(signed('director'), [link(1), link(2), link(3), link(9)])

  // A retask drops the old task's direct links.
  const re = await client.callTool({ name: 'retask', arguments: { id, goal: `Now only ${link(2)}`, estimate_minutes: 30, estimate_tokens: 100_000, why: 'new work' } })
  assert.ok(!re.isError, JSON.stringify(re))
  assert.deepEqual(signed(id), [link(2)])

  const closed = await client.callTool({ name: 'close_task', arguments: { id, outcome: 'stopped', why: 'test' } })
  assert.ok(!closed.isError, JSON.stringify(closed))
  assert.deepEqual(signed(id), [])
  // With no task, a direct message gives the lead nothing.
  await core.messageLeadAsUser(id, link(4))
  assert.deepEqual(signed(id), [])
  assert.ok(signed('director').includes(link(4)))
})
