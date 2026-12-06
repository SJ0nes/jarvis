import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startDirectorTools, stopDirectorTools, type DirectorDeps } from '../src/main/director.ts'

const sent: { id: string; text: string; answering?: string }[] = []
const asked: { q: string; key?: string; extra?: unknown }[] = []
const deps: DirectorDeps = {
  projects: () => [{ name: 'Jarvis', folder: 'C:/p/jarvis', status: 'active', liveUsers: 'no' }],
  leads: () => [{ id: 'lead-jarvis', project: 'Jarvis', model: 'sonnet', status: 'working', title: 'Build wake.ts' }],
  otherSessions: async () => ['abc · C:/p/other · idle'],
  startLead: async (project, _goal, model, est, effort) =>
    project === 'Jarvis'
      ? { id: 'lead-jarvis', budget: { minutes: est.minutes * 2, tokens: est.tokens * 2 }, model: model || 'sonnet', effort: effort ?? 'medium' }
      : { error: `no project named ${project}` },
  extendBudget: (id, extra) => `${id} +${extra.minutes} min`,
  closeTask: (id, outcome) => `Recorded: ${id} ${outcome}`,
  estimates: () => 'No finished tasks yet.',
  messageLead: async (id, text, answering) => {
    sent.push({ id, text, answering })
    return true
  },
  stopLead: async () => true,
  progress: (p) => `progress of ${p}`,
  readLead: () => 'last reply',
  askUser: async (q, _o, key, extra) => {
    asked.push({ q, key, extra })
    if (q.startsWith('Unknown')) return { notAsked: 'Not asked: no verified refusal.' }
    return q.startsWith('Later') ? null : 'yes'
  },
  setTopic: (t) => (t ? `Topic is now ${t}.` : 'No topic now.'),
  fileReport: (project, summary) => `filed ${project}: ${summary}`,
  decide: (id, decision, comment) => `${id} ${decision} ${comment ?? ''}`.trim(),
  askApprovalBatch: (lead, keys, note) => `batch ${lead} ${keys.join(',')} ${note}`,
  usage: () => '5-hour 10%'
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
  return r.content.map((c) => c.text).join('')
}

test('the Director reaches every tool over MCP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-dir-'))
  const cfg = JSON.parse(readFileSync(await startDirectorTools(deps, dir), 'utf8'))
  const url = cfg.mcpServers.jarvis.url as string
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  const names = (await client.listTools()).tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['add_project', 'ask_user', 'brief_feedback', 'brief_rules', 'brief_schedule', 'cancel_alert', 'cancel_queued', 'close_task', 'decide', 'estimates', 'extend_budget', 'file_report', 'grant_browser', 'grants', 'health', 'inbox', 'incident', 'intraday', 'list_alerts', 'list_projects', 'list_queued', 'list_sessions', 'market_archive', 'merge_lead', 'message_lead', 'morning_brief', 'news', 'pause_everything', 'plan_reserve', 'portfolio','push', 'queue_lead', 'quote', 'read_lead', 'read_progress', 'research_gap', 'research_log', 'research_rules', 'restart', 'retask', 'review', 'run_end', 'run_forecast', 'run_preleave', 'run_save', 'run_show', 'run_start', 'run_task_done', 'set_alert', 'set_topic', 'start_lead', 'stop_lead', 'todo_add', 'todo_done', 'todo_drop', 'todo_list', 'token_notes', 'token_notes_add', 'usage', 'withdraw_grant'])
  assert.match(await call(client, 'portfolio'), /Not available/)
  assert.match(await call(client, 'market_archive'), /^n\/a: the archive is not wired/)
  deps.marketArchive = () => 'Archive 2026-11-30: 3 saved'
  assert.equal(await call(client, 'market_archive'), 'Archive 2026-11-30: 3 saved')
  delete deps.marketArchive
  assert.match(await call(client, 'push', { project: 'Jarvis', why: 'tests pass' }), /not available/i)
  deps.push = async (project, branch, why) => `pushed ${project} ${branch ?? 'current'} (${why})`
  assert.equal(await call(client, 'push', { project: 'Jarvis', why: 'tests pass' }), 'pushed Jarvis current (tests pass)')
  assert.equal(await call(client, 'push', { project: 'Jarvis', branch: 'feat', why: 'x' }), 'pushed Jarvis feat (x)')
  delete deps.push
  assert.match(await call(client, 'list_queued'), /not available/i)
  assert.match(await call(client, 'cancel_queued', { id: 's1', why: 'stale' }), /not available/i)
  assert.match(await call(client, 'pause_everything', { reason: 'plan nearly used' }), /not available/i)
  assert.equal(await call(client, 'restart', { why: 'user asked' }), 'Restarting is not available.')
  deps.restart = async (a) => `restart ${a.rebuild} ${a.when} (${a.why})`
  assert.equal(await call(client, 'restart', { why: 'user asked' }), 'restart auto now (user asked)')
  delete deps.restart
  deps.pauseEverything = (reason) => `paused (${reason})`
  assert.equal(await call(client, 'pause_everything', { reason: 'plan nearly used' }), 'paused (plan nearly used)')
  delete deps.pauseEverything
  assert.match(await call(client, 'list_sessions'), /lead-jarvis · Jarvis · sonnet · working[\s\S]*Other sessions:\nabc/)
  assert.match(await call(client, 'start_lead', { project: 'Nope', goal: 'x', estimate_minutes: 10, estimate_tokens: 5000 }), /Could not start: no project named Nope/)
  assert.match(await call(client, 'start_lead', { project: 'Jarvis', goal: 'x', estimate_minutes: 30, estimate_tokens: 100000 }), /on sonnet at medium effort, budget 60 min and 200000 tokens/)
  assert.match(await call(client, 'start_lead', { project: 'Jarvis', goal: 'x', model: 'haiku', effort: 'low', estimate_minutes: 5, estimate_tokens: 5000 }), /on haiku at low effort/)
  assert.match(await call(client, 'extend_budget', { id: 'lead-jarvis', extra_minutes: 15, extra_tokens: 0, why: 'nearly done' }), /lead-jarvis \+15 min/)
  assert.match(await call(client, 'close_task', { id: 'lead-jarvis', outcome: 'done', why: 'checks pass' }), /Recorded: lead-jarvis done/)
  assert.match(await call(client, 'message_lead', { id: 'lead-jarvis', text: 'Use 5', answering: 'Page size?' }), /Sent/)
  assert.deepEqual(sent.at(-1), { id: 'lead-jarvis', text: 'Use 5', answering: 'Page size?' })
  assert.match(await call(client, 'message_lead', { id: 'ghost', text: 'hi' }), /not a running lead/)
  // Asked to be told, but there is no task to hang that on: nothing is typed.
  const leads = deps.leads
  deps.leads = () => leads().map((l) => ({ ...l, budget: 'no open task' }))
  const before = sent.length
  assert.match(await call(client, 'message_lead', { id: 'lead-jarvis', text: 'New work', tell_when_done: true }), /^Not sent to lead-jarvis: it has no open task.*retask.*without tell_when_done/)
  assert.equal(sent.length, before, 'the message was typed')
  assert.match(await call(client, 'message_lead', { id: 'lead-jarvis', text: 'Thanks', tell_when_done: false }), /^Sent to lead-jarvis/)
  assert.equal(await call(client, 'message_lead', { id: 'lead-jarvis', text: 'Thanks' }), 'Sent to lead-jarvis.')
  assert.equal(sent.length, before + 2)
  deps.leads = leads
  assert.equal(await call(client, 'ask_user', { question: 'Push?', approval_key: '0123456789abcdef' }), 'User: yes')
  assert.equal(asked.at(-1)?.key, '0123456789abcdef')
  // A refusal to ask is Jarvis's own line, never shown as the user's answer.
  assert.equal(await call(client, 'ask_user', { question: 'Unknown key', approval_key: '0123456789abcdef' }), 'Not asked: no verified refusal.')
  const k2 = 'fedcba9876543210'
  assert.equal(await call(client, 'ask_user', { question: 'Two pushes', approval_keys: ['0123456789abcdef', k2], lead: 'lead-jarvis' }), `batch lead-jarvis 0123456789abcdef,${k2} Two pushes`)
  assert.match(await call(client, 'ask_user', { question: 'x', approval_keys: [k2] }), /go together/)
  assert.match(await call(client, 'ask_user', { question: 'x', approval_keys: [k2], approval_key: k2, lead: 'lead-jarvis' }), /not both/)
  assert.match(await call(client, 'extend_budget', { id: 'lead-jarvis', extra_minutes: 15, extra_tokens: 0 }), /why|invalid|required/i)
  await client.close()
  stopDirectorTools()
})

test('plan_reserve is for the Director and the front voice; null reaches the dep and no arguments means read', async () => {
  const seen: unknown[] = []
  const withReserve: DirectorDeps = { ...deps, planReserve: (c) => (seen.push(c), 'LINES') }
  for (const role of ['director', 'front'] as const) {
    const cfg = JSON.parse(readFileSync(await startDirectorTools(withReserve, mkdtempSync(join(tmpdir(), 'jarvis-dir-')), role), 'utf8'))
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.jarvis.url as string)))
    const tool = (await client.listTools()).tools.find((t) => t.name === 'plan_reserve')
    assert.match(tool?.description ?? '', /only when the user asks/)
    assert.equal(await call(client, 'plan_reserve'), 'LINES')
    assert.equal(await call(client, 'plan_reserve', { fivePct: null, weekPct: 90 }), 'LINES')
    await client.close()
    stopDirectorTools()
  }
  assert.deepEqual(seen, [null, { fivePct: null, weekPct: 90 }, null, { fivePct: null, weekPct: 90 }])
})

test('the six research tools are for the Director role only, and research_rules returns what its dep returns',async () => {
  const research = ['news', 'quote', 'intraday', 'research_log', 'research_gap', 'research_rules']
  const withRules: DirectorDeps = { ...deps, researchRules: () => 'RULES TEXT' }
  const cfg = JSON.parse(readFileSync(await startDirectorTools(withRules, mkdtempSync(join(tmpdir(), 'jarvis-dir-'))), 'utf8'))
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.jarvis.url as string)))
  const directorNames = (await client.listTools()).tools.map((t) => t.name)
  for (const n of research) assert.ok(directorNames.includes(n), `director lacks ${n}`)
  assert.equal(await call(client, 'research_rules'), 'RULES TEXT')
  await client.close()
  stopDirectorTools()
  const front = JSON.parse(readFileSync(await startDirectorTools(withRules, mkdtempSync(join(tmpdir(), 'jarvis-dir-')), 'front'), 'utf8'))
  const fc = new Client({ name: 'test', version: '1' })
  await fc.connect(new StreamableHTTPClientTransport(new URL(front.mcpServers.jarvis.url as string)))
  const names = (await fc.listTools()).tools.map((t) => t.name)
  for (const n of research) assert.ok(!names.includes(n), `front has ${n}`)
  await fc.close()
  stopDirectorTools()
})

test('no Director tool can give a thumb, and review only reads (kind picks the daily review, week note or cards)', async () => {
  const seen: unknown[] = []
  const rateCalls: string[] = []
  const withCards = { ...deps, review: (f: { kind: string; day?: string }) => (seen.push(f), f.kind === 'daily' ? `REVIEW ${f.day ?? 'latest'}` : f.kind === 'week' ? 'WEEK NOTE' : 'CARDS'), rateTask: () => rateCalls.push('rate') } as unknown as DirectorDeps
  for (const role of ['director', 'front'] as const) {
    const cfg = JSON.parse(readFileSync(await startDirectorTools(withCards, mkdtempSync(join(tmpdir(), 'jarvis-dir-')), role), 'utf8'))
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.jarvis.url as string)))
    const tools = (await client.listTools()).tools
    for (const t of tools) {
      assert.doesNotMatch(t.name, /thumb|rate/i, t.name)
      if (t.name !== 'review') assert.doesNotMatch(t.description ?? '', /\bthumbs?\b|\brat(e|ing)\b/i, t.name)
    }
    assert.equal(tools.find((t) => t.name === 'scorecards'), undefined)
    const sc = tools.find((t) => t.name === 'review')
    if (role === 'director') {
      assert.match(sc?.description ?? '', /Marks are the user's only/)
      assert.match(sc?.description ?? '', /applies nothing/)
      assert.equal(await call(client, 'review', { kind: 'week' }), 'WEEK NOTE')
      assert.equal(await call(client, 'review', { kind: 'daily' }), 'REVIEW latest')
      assert.equal(await call(client, 'review', { kind: 'daily', day: '2026-11-30' }), 'REVIEW 2026-11-30')
      assert.equal(await call(client, 'review', { kind: 'cards', up: true, thumb: true, rate: 'up' }), 'CARDS')
      assert.equal(await call(client, 'review', { kind: 'cards' }), 'CARDS')
    } else assert.equal(sc, undefined)
    assert.deepEqual(rateCalls, [])
    await client.close()
    stopDirectorTools()
  }
})

test('the to-do tools pass their fields on, and the front voice only lists and adds', async () => {
  const seen: unknown[] = []
  const withTodos: DirectorDeps = {
    ...deps,
    todoAdd: (a) => (seen.push(a), 'ADDED'),
    todoList: (f) => (seen.push(f), 'LISTED'),
    todoDone: (id) => `done ${id}`,
    todoDrop: (id) => `dropped ${id}`
  }
  for (const role of ['director', 'front'] as const) {
    const cfg = JSON.parse(readFileSync(await startDirectorTools(withTodos, mkdtempSync(join(tmpdir(), 'jarvis-dir-')), role), 'utf8'))
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.jarvis.url as string)))
    const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('todo_')).sort()
    assert.deepEqual(names, role === 'front' ? ['todo_add', 'todo_list'] : ['todo_add', 'todo_done', 'todo_drop', 'todo_list'])
    seen.length = 0
    assert.equal(await call(client, 'todo_add', { project: 'Jarvis', text: 'x', user_asked: false }), 'ADDED')
    assert.equal(await call(client, 'todo_add', { project: 'Jarvis', text: 'y', user_asked: true, mode: 'unattended', priority: 1, finish_test: 'passes' }), 'ADDED')
    assert.equal(await call(client, 'todo_list'), 'LISTED')
    assert.equal(await call(client, 'todo_list', { project: 'Jarvis', status: 'all' }), 'LISTED')
    assert.deepEqual(seen, [
      { project: 'Jarvis', text: 'x', userAsked: false, mode: undefined, priority: undefined, finishTest: undefined },
      { project: 'Jarvis', text: 'y', userAsked: true, mode: 'unattended', priority: 1, finishTest: 'passes' },
      { project: undefined, status: undefined },
      { project: 'Jarvis', status: 'all' }
    ])
    assert.match(await call(client, 'todo_add', { project: 'Jarvis', text: 'x' }), /user_asked|invalid|required/i)
    assert.match(await call(client, 'todo_add', { project: 'Jarvis', text: 'x', user_asked: true, priority: 4 }), /invalid|priority/i)
    assert.equal(seen.length, 4)
    if (role === 'director') {
      assert.equal(await call(client, 'todo_done', { id: 'a1' }), 'done a1')
      assert.equal(await call(client, 'todo_drop', { id: 'a2' }), 'dropped a2')
    }
    await client.close()
    stopDirectorTools()
  }
})

test('the run tools are for the Director only, and run_save needs every list, so a re-save cannot drop one unsaid', async () => {
  const seen: unknown[] = []
  const withRun: DirectorDeps = { ...deps, runSave: (p) => (seen.push(p), 'SAVED'), runShow: () => 'SHOWN', runForecast: () => 'FORECAST', runPreLeave: async (hours) => `PRELEAVE ${hours}`, runStart: () => 'STARTED', runTaskDone: (p, t, o) => `MARKED ${p} ${t} ${o}`, runEnd: (why) => `ENDED ${why}` }
  for (const role of ['director', 'front'] as const) {
    const cfg = JSON.parse(readFileSync(await startDirectorTools(withRun, mkdtempSync(join(tmpdir(), 'jarvis-dir-')), role), 'utf8'))
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.jarvis.url as string)))
    const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('run_')).sort()
    assert.deepEqual(names, role === 'front' ? [] : ['run_end', 'run_forecast', 'run_preleave', 'run_save', 'run_show', 'run_start', 'run_task_done'])
    if (role === 'director') {
      const task = { id: 'a', title: 'Fix', minutes: 30, tokens: 1000, after: [], approvedBy: 'user', needs: 'a press' }
      const added = { ...task, id: 'b', approvedBy: 'director', reason: 'r', benefit: 'b', finishTest: 'f', serves: 'ship', kind: 'fault' }
      const full = { project: 'Jarvis', goal: 'ship', limits: [], worthwhile: [], decisions: [], priority: 1, tasks: [task, added] }
      assert.equal(await call(client, 'run_save', { projects: [full] }), 'SAVED')
      assert.deepEqual(seen, [[full]])
      assert.match(await call(client, 'run_save', { projects: [{ ...full, limits: undefined }] }), /invalid|limits|required/i)
      assert.match(await call(client, 'run_save', { projects: [full], dailyTokens: 0 }), /invalid|dailyTokens/i)
      assert.match(await call(client, 'run_save', { projects: [{ ...full, tasks: undefined }] }), /invalid|tasks|required/i)
      assert.equal(seen.length, 1)
      assert.equal(await call(client, 'run_show'), 'SHOWN')
      assert.equal(await call(client, 'run_forecast'), 'FORECAST')
      assert.equal(await call(client, 'run_preleave', { hours: 8 }), 'PRELEAVE 8')
      assert.equal(await call(client, 'run_start'), 'STARTED')
      assert.equal(await call(client, 'run_task_done', { project: 'Jarvis', task: 'a', outcome: 'failed' }), 'MARKED Jarvis a failed')
      assert.equal(await call(client, 'run_end', { why: 'back' }), 'ENDED back')
    }
    await client.close()
    stopDirectorTools()
  }
})

test('a request without the secret path is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-dir-'))
  const url = new URL(JSON.parse(readFileSync(await startDirectorTools(deps, dir), 'utf8')).mcpServers.jarvis.url)
  const r = await fetch(`http://${url.host}/0000/mcp`, { method: 'POST' })
  assert.equal(r.status, 404)
  stopDirectorTools()
})

test('a question carries its project, urgency, default and deadline, and returns at once', async () => {
  const cfg = JSON.parse(readFileSync(await startDirectorTools(deps, mkdtempSync(join(tmpdir(), 'jarvis-dir-'))), 'utf8'))
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.jarvis.url as string)))
  const r = await call(client, 'ask_user', { question: 'Later: ship the docs?', project: 'the blog', urgency: 'whenever', default: 'ship them', deadline_minutes: 30 })
  assert.match(r, /inbox, with "ship them" standing after 30 minutes/)
  const last = asked.at(-1) as { extra: Record<string, unknown> }
  assert.deepEqual(last.extra, { project: 'the blog', urgency: 'whenever', default: 'ship them', deadlineMinutes: 30, waitMs: 0, summary: undefined, recommendation: undefined, detail: undefined })
  const said = { summary: 'The blog release is ready.', recommendation: 'Publish it.', detail: 'Three posts changed.' }
  await call(client, 'ask_user', { question: 'Later: publish it?', ...said })
  assert.deepEqual((asked.at(-1) as { extra: Record<string, unknown> }).extra, { project: undefined, urgency: undefined, default: undefined, deadlineMinutes: undefined, waitMs: 0, ...said })
  assert.equal(await call(client, 'set_topic', { topic: 'the recipe app' }), 'Topic is now the recipe app.')
  assert.equal(await call(client, 'file_report', { project: 'the blog', summary: 'Release notes written' }), 'filed the blog: Release notes written')
  assert.equal(await call(client, 'decide', { item: 'q4', decision: 'reject', comment: 'shorter please' }), 'q4 reject shorter please')
  await client.close()
})
