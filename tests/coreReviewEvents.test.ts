// Helper, approval and incident events as core.ts writes them: the real core, Director tools and guard decision, with a
// stand-in session host (no claude, no PTY). Everything it reads or writes is in a temp folder, the home folder included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
// @ts-expect-error plain JavaScript hook script without types
import { decide, refusalRecord } from '../hooks/guard.mjs'
import { createCore } from '../src/main/core.ts'
import { stopDirectorTools } from '../src/main/director.ts'
import type { createHost, SessionSpec } from '../src/main/host.ts'
import { defaultProfile } from '../src/main/profile.ts'

function standInHost() {
  const sessions = new Map<string, SessionSpec>()
  const sent: { id: string; text: string }[] = []
  let onExit: NonNullable<Parameters<typeof createHost>[0]>['onExit']
  const create: typeof createHost = (deps) => {
    onExit = deps?.onExit
    return {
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
    }
  }
  const exit = (id: string, requested = false): void => {
    sessions.delete(id)
    onExit?.(id, 1, { requested, tail: '' })
  }
  return { create, sent, exit }
}

test('helpers, approvals and incidents are written as events', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-review-'))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  const mapDir = join(root, 'map')
  const projectDir = join(root, 'project')
  for (const d of [home, dataDir, join(mapDir, 'Projects'), join(projectDir, 'docs'), join(root, 'transcript', 'subagents')]) mkdirSync(d, { recursive: true })
  Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: join(home, 'appdata'), CLAUDE_CONFIG_DIR: join(home, '.claude'), JARVIS_NO_AUTOSTART: '1' })
  assert.equal(homedir(), home)
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [projectDir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
  writeFileSync(join(mapDir, 'Projects', 'Demo.md'), `---\nfolder: '${projectDir}'\n---\n\n# Demo\n`)
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, '')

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
  const write = (record: object): void => appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n')

  const host = standInHost()
  const profile = { ...defaultProfile(dataDir, home), name: 'Tester', mapDir, projectsRoot: root, activeHours: [0, 24] as [number, number], remoteName: '' }
  const core = await createCore({ repoDir: fileURLToPath(new URL('..', import.meta.url)), dataDir, profile, remote: false, createHost: host.create })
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

  type Line = { kind: string; lead: string; project: string; taskId: string | null; item?: string; keys?: string[]; key?: string; yes?: boolean; why?: string; helper?: string; by?: string; text?: string; due?: string }
  const lines = (prefix: string): Line[] => readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Line).filter((l) => l.kind.startsWith(prefix))

  const mcp = JSON.parse(readFileSync(join(dataDir, 'sessions', 'director-mcp.json'), 'utf8')) as { mcpServers: { jarvis: { url: string } } }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.mcpServers.jarvis.url)))
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })

  /** A started lead with its goal taken. */
  async function lead(session: string) {
    const started = await core.startLead('Demo', 'The goal.', 'sonnet', { minutes: 600, tokens: 5_000_000 })
    assert.ok(!('error' in started), JSON.stringify(started))
    const id = started.id
    const settings = JSON.parse(readFileSync(join(dataDir, 'sessions', `${id}.json`), 'utf8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } }
    const hookUrl = /http:\/\/\S+/.exec(settings.hooks.SessionStart[0].hooks[0].command)![0]
    const hook = async (body: object): Promise<void> => {
      const r = await fetch(hookUrl, { method: 'POST', body: JSON.stringify({ session_id: session, transcript_path: transcript, ...body }) })
      assert.equal(r.status, 204)
    }
    await advance(1000)
    await hook({ hook_event_name: 'SessionStart', source: 'startup' })
    await advance(2000)
    const goal = host.sent.find((s) => s.id === id)!.text
    write({ type: 'user', message: { content: goal } })
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: goal })
    await advance(6000)

    const approvals = join(dataDir, 'approvals.json')
    /** The real guard's decision on a command that needs the user's yes. */
    const guarded = (branch: string, command = `git push origin ${branch}`) => {
      const event = { tool_name: 'Bash', tool_input: { command }, cwd: projectDir, session_id: session }
      return { event, d: decide(event, approvals, join(dataDir, 'rules.json')) }
    }
    /** A refusal the core has verified, so an approval can be asked for it. */
    const refused = async (branch: string, command?: string): Promise<string> => {
      const { event, d } = guarded(branch, command)
      assert.equal(d.allow, false)
      appendFileSync(join(dataDir, 'refusals.jsonl'), JSON.stringify(refusalRecord(event, d, id)) + '\n')
      await advance(6000)
      return d.key as string
    }
    const asked = async (tool: string, args: Record<string, unknown>): Promise<string> => {
      // The tool waits on a (mocked) timer for an answer: tick it along until the call returns.
      const state = { settled: false }
      const pending = call(tool, args).finally(() => (state.settled = true))
      while (!state.settled) {
        t.mock.timers.tick(1)
        await new Promise((r) => setImmediate(r))
      }
      await pending
      return lines('approval-asked').at(-1)!.item!
    }
    return { id, hook, guarded, refused, asked }
  }

  // Helpers.
  const a = await lead('s1')
  const helper = (name: string, meta: object): void => {
    writeFileSync(join(root, 'transcript', 'subagents', `agent-${name}.meta.json`), JSON.stringify({ description: 'secret helper task', model: 'claude-sonnet-5-5', ...meta }))
    writeFileSync(join(root, 'transcript', 'subagents', `agent-${name}.jsonl`), JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: 'secret helper task' } }) + '\n')
  }
  helper('one', {})
  helper('two', {})
  // The test's clock runs ahead of the file system's: keep "two" looking active throughout.
  const ahead = new Date(Date.now() + 3_600_000)
  utimesSync(join(root, 'transcript', 'subagents', 'agent-two.jsonl'), ahead, ahead)
  await advance(20_000)
  helper('one', { finished: true })
  await advance(20_000)

  // Approvals: used; answered no; batch, answered yes, never used, lead stopped.
  const used = await a.refused('one')
  const q1 = await a.asked('ask_user', { question: 'May it?', approval_key: used })
  core.answerByUser(q1, 'Yes')
  assert.equal(a.guarded('one').d.allow, true)
  await advance(3000)

  const no = await a.refused('two')
  const q2 = await a.asked('ask_user', { question: 'May it?', approval_key: no })
  core.answerByUser(q2, 'No')

  // A batch never covers a git push, so these two are another kind of refused command.
  const unused = [await a.refused('three', 'npm publish --tag three'), await a.refused('four', 'npm publish --tag four')]
  const q3 = await a.asked('ask_user', { question: 'May it?', lead: a.id, approval_keys: unused })
  core.answerByUser(q3, 'Yes')
  await advance(3000)

  // Incidents: the lead's note when its turn ends, and the Director's tool.
  writeFileSync(join(projectDir, 'docs', 'progress.md'), '# Progress\n\n## Incident\n- none\n')
  await a.hook({ hook_event_name: 'Stop' })
  await advance(6000)
  assert.deepEqual(lines('incident'), [], 'incident only if recorded')
  writeFileSync(join(projectDir, 'docs', 'progress.md'), '# Progress\n\n## Incident\n- Broke the build.\n')
  for (let i = 0; i < 2; i++) {
    await a.hook({ hook_event_name: 'UserPromptSubmit', prompt: 'carry on' })
    await advance(2000)
    await a.hook({ hook_event_name: 'Stop' })
    await advance(6000)
  }
  await call('incident', { text: 'Wrong file sent.', lead: a.id })
  await call('incident', { text: 'y'.repeat(400) })
  const wrong = await call('incident', { text: 'No such lead.', lead: 'nobody' })
  assert.match(JSON.stringify(wrong), /not a running lead/)
  assert.deepEqual(lines('incident').map((l) => [l.by, l.lead, l.project, l.text]), [
    ['lead', a.id, 'Demo', 'Broke the build.'],
    ['director', a.id, 'Demo', 'Wrong file sent.'],
    ['director', 'director', 'Jarvis', 'y'.repeat(300)]
  ])
  assert.ok(!host.sent.some((s) => s.text.includes('Broke the build')), 'incident text was sent on')

  // Asked but answered only after the lead is gone, and a yes the lead was stopped before using.
  const late = await a.refused('five')
  const q4 = await a.asked('ask_user', { question: 'May it?', approval_key: late })
  host.exit(a.id, true)
  await advance(2000)
  core.answerByUser(q4, 'Yes')
  await advance(2000)

  const taskA = lines('goal-queued')[0].taskId
  assert.deepEqual(lines('helper').map((l) => `${l.kind} ${l.helper} ${l.why ?? ''}`.trim()).sort(), [
    'helper-end one done', 'helper-end two lead-ended', 'helper-start one', 'helper-start two'
  ])
  assert.ok(lines('helper').every((l) => l.lead === a.id && l.project === 'Demo' && l.taskId === taskA))
  assert.ok(!readFileSync(join(dataDir, 'events.jsonl'), 'utf8').includes('secret'))

  const approvalEvents = lines('approval')
  assert.deepEqual(approvalEvents.map((l) => [l.kind.slice('approval-'.length), l.item, l.keys ?? l.key, l.yes ?? l.why ?? '']), [
    ['asked', q1, [used], ''],
    ['decided', q1, [used], true],
    ['used', q1, used, ''],
    ['asked', q2, [no], ''],
    ['decided', q2, [no], false],
    ['asked', q3, unused, ''],
    ['decided', q3, unused, true],
    ['asked', q4, [late], ''],
    ['unusable', q3, [unused[0]], 'not used: lead stopped'],
    ['unusable', q3, [unused[1]], 'not used: lead stopped'],
    ['decided', q4, [late], true],
    ['unusable', q4, [late], 'not used: lead not running']
  ])
  assert.ok(approvalEvents.every((l) => l.lead === a.id && l.project === 'Demo' && l.taskId === taskA))
})
