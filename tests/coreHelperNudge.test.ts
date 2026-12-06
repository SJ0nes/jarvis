// The helper check-in in core.ts: the real core with a stand-in session host (no claude, no PTY). A quiet helper makes its
// lead a check-in only while the lead is working on a task of its own: not during a plan hold, not over budget, and not
// for a helper that started before the current task. Everything it reads or writes is in a temp folder.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  const create: typeof createHost = () => ({
    start: (spec) => void sessions.set(spec.id, spec),
    write: (id) => sessions.has(id),
    send: async (id, text) => {
      sent.push({ id, text })
      return sessions.has(id)
    },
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
  return { create, sent }
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-nudge-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), projectDir, join(root, 'one', 'subagents'), join(root, 'two', 'subagents')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [projectDir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)
  const otherDir = join(root, 'project2')
  mkdirSync(otherDir)
  writeFileSync(join(mapDir, 'Projects', 'Other.md'), `---\nfolder: '${otherDir}'\n---\n\n# Other\n`)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: Object.fromEntries([projectDir, otherDir].map((d) => [d.replace(/\\/g, '/'), { hasTrustDialogAccepted: true }])) }))
  writeFileSync(join(root, 'one.jsonl'), '')
  writeFileSync(join(root, 'two.jsonl'), '')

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

  const host = standInHost()
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: host.create })
  t.after(async () => {
    await core.shutdown()
    stopDirectorTools()
    for (const s of servers) {
      s.closeAllConnections()
      s.close()
    }
    rmSync(root, { recursive: true, force: true })
  })

  /** A started lead at work on its task, its transcript in `<root>/<dir>.jsonl`. */
  async function lead(dir: string, minutes: number, project = 'Demo') {
    const started = await core.startLead(project, 'The goal.', 'sonnet', { minutes, tokens: 5_000_000 })
    assert.ok(!('error' in started), JSON.stringify(started))
    const id = started.id
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
    const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
    const hook = async (body: object): Promise<void> => {
      const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: `s-${dir}`, transcript_path: join(root, `${dir}.jsonl`), ...body }) })
      assert.equal(r.status, 204)
    }
    await advance(1000)
    await hook({ hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    const goal = host.sent.find((s) => s.id === id)!.text
    writeFileSync(join(root, `${dir}.jsonl`), JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: goal } }) + '\n')
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
    await advance(6000)
    return id
  }
  /** A helper that never adds to its transcript; `startedAt` is when its first line says it began. */
  const helper = (dir: string, name: string, startedAt = Date.now()): void => {
    writeFileSync(join(root, dir, 'subagents', `agent-${name}.meta.json`), JSON.stringify({ description: `helper ${name}`, model: 'claude-sonnet-5-5' }))
    writeFileSync(join(root, dir, 'subagents', `agent-${name}.jsonl`), JSON.stringify({ timestamp: new Date(startedAt).toISOString(), type: 'user', message: { content: `helper ${name}` } }) + '\n')
  }
  const checkIns = (id: string, name: string): number => host.sent.filter((s) => s.id === id && s.text.includes('[Jarvis check-in]') && s.text.includes(`"helper ${name}" has added nothing`)).length
  return { root, host, core, advance, lead, helper, checkIns }
}

test('a helper from before the current task is timed from the task\'s start', { timeout: 120_000 }, async (t) => {
  const { root, host, advance, lead, helper } = await setup(t)
  const a = await lead('one', 600)
  helper('one', 'long', Date.now() - 3_600_000)
  const file = join(root, 'one', 'subagents', 'agent-long.jsonl')
  const reports = (): string[] => host.sent.filter((s) => s.id === a && /"helper long".*has been running for/.test(s.text)).map((s) => s.text)
  /** Minutes pass while the helper keeps writing, so it is never the quiet one. */
  const minutes = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      utimesSync(file, Date.now() / 1000, Date.now() / 1000)
      await advance(60_000)
    }
  }
  await minutes(40)
  assert.deepEqual(reports(), [], 'timed from before the task')
  await minutes(30)
  assert.equal(reports().length, 1)
  assert.match(reports()[0], /has been running for 6\d minutes/)
})

test('a quiet helper is checked in on only for a working lead with a task of its own', { timeout: 120_000 }, async (t) => {
  const { host, core, advance, lead, helper, checkIns } = await setup(t)
  const a = await lead('one', 600)

  // A helper of this task, seen working, is cut off by a hold longer than five minutes: it is not nudged about after.
  helper('one', 'cut')
  await advance(60_000)
  // Held plan: the quiet helper is not nudged about while everything is paused.
  assert.match(core.pausePlan('user'), /paused/i)
  helper('one', 'held')
  await advance(6 * 60_000)
  assert.equal(checkIns(a, 'held'), 0, 'checked in during a plan hold')
  assert.match(core.resumePlan(), /resumed|carry on|lifted|nothing/i)
  await advance(2 * 60_000)
  assert.equal(checkIns(a, 'cut'), 0, 'checked in about a helper cut off by the hold')

  // A helper that began before the lead's current task belongs to the old one.
  helper('one', 'old', Date.now() - 3_600_000)
  await advance(7 * 60_000)
  assert.equal(checkIns(a, 'old'), 0, 'checked in about a helper from before the task')

  // Working lead, helper of this task, quiet for five minutes: told once.
  helper('one', 'quiet')
  await advance(6 * 60_000)
  assert.equal(checkIns(a, 'quiet'), 1, 'no check-in for a quiet helper of the current task')

  // Over its budget (paused): nothing is asked of it.
  const b = await lead('two', 1, 'Other')
  await advance(3 * 60_000)
  assert.ok(host.sent.some((s) => s.id === b && /pause/i.test(s.text)), 'the lead was not paused')
  helper('two', 'paused')
  await advance(7 * 60_000)
  assert.equal(checkIns(b, 'paused'), 0, 'checked in with a paused lead')
})
