import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StatusUpdate } from '../src/shared/types.ts'
import { applyHook, claudeHookSettings, startStatusService, track } from '../src/main/status.ts'

const updates: StatusUpdate[] = []
await startStatusService((u) => updates.push(u))
const last = (id: string) => [...updates].reverse().find((u) => u.id === id)

test('Claude hook events drive working → needs → working → done', () => {
  track('p1', 'hooks')
  applyHook('p1', { hook_event_name: 'SessionStart' })
  assert.equal(last('p1')?.status, 'idle')
  applyHook('p1', { hook_event_name: 'UserPromptSubmit', prompt: 'Fix the screener\nso delisted tickers show' })
  assert.equal(last('p1')?.status, 'working')
  assert.equal(last('p1')?.title, 'Fix the screener')
  applyHook('p1', { hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' })
  assert.equal(last('p1')?.status, 'needs')
  assert.equal(last('p1')?.message, 'Claude needs your permission to use Bash')
  applyHook('p1', { hook_event_name: 'PreToolUse' })
  assert.equal(last('p1')?.status, 'working')
  applyHook('p1', { hook_event_name: 'Stop' })
  assert.equal(last('p1')?.status, 'done')
})

test('the idle reminder after a finished turn does not count as needs-you', () => {
  track('p2', 'hooks')
  applyHook('p2', { hook_event_name: 'Stop' })
  applyHook('p2', { hook_event_name: 'Notification', message: 'Claude is waiting for your input' })
  assert.equal(last('p2')?.status, 'done')
  applyHook('p2', { hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'x' })
  assert.equal(last('p2')?.status, 'done')
})

test('a turn that leaves background work running stays working until a later Stop has none', () => {
  track('p5', 'hooks')
  applyHook('p5', { hook_event_name: 'UserPromptSubmit', prompt: 'Run the build in the background' })
  // Payload shape captured from Claude Code 2.1.301.
  const shell = { id: 'byetk68yq', type: 'shell', status: 'running', description: 'Build', command: 'npm run build' }
  applyHook('p5', { hook_event_name: 'Stop', background_tasks: [shell], session_crons: [] })
  assert.equal(last('p5')?.status, 'working')
  assert.equal(last('p5')?.background, 1)
  // A sub-agent finishing updates the count but never ends the turn.
  applyHook('p5', { hook_event_name: 'SubagentStop', background_tasks: [shell, { id: 'a1', type: 'agent', status: 'running' }] })
  assert.equal(last('p5')?.status, 'working')
  assert.equal(last('p5')?.background, 2)
  applyHook('p5', { hook_event_name: 'Stop', background_tasks: [{ ...shell, status: 'completed' }], session_crons: [] })
  assert.equal(last('p5')?.status, 'done')
  assert.equal(last('p5')?.background, 0)
})

test('SubagentStop mid-turn with nothing in the background does not mark the pane done', () => {
  track('p6', 'hooks')
  applyHook('p6', { hook_event_name: 'UserPromptSubmit', prompt: 'Explore the repo' })
  applyHook('p6', { hook_event_name: 'SubagentStop', background_tasks: [] })
  assert.equal(last('p6')?.status, 'working')
})

test('a Stop without background_tasks (older Claude Code) still means done', () => {
  track('p7', 'hooks')
  applyHook('p7', { hook_event_name: 'UserPromptSubmit', prompt: 'x' })
  applyHook('p7', { hook_event_name: 'Stop' })
  assert.equal(last('p7')?.status, 'done')
})

test('a StopFailure ends a lead turn like a Stop, but not a sub-agent one, the Director or the front voice', () => {
  track('lead-fail', 'hooks')
  applyHook('lead-fail', { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  applyHook('lead-fail', { hook_event_name: 'StopFailure', error: 'server_error', agent_id: 'a1' })
  assert.equal(last('lead-fail')?.status, 'working')
  applyHook('lead-fail', { hook_event_name: 'StopFailure', error: 'server_error' })
  assert.equal(last('lead-fail')?.status, 'done')
  assert.equal(last('lead-fail')?.turnEnded, true)
  assert.equal(last('lead-fail')?.background, 0)
  const count = () => updates.filter((u) => u.id === 'lead-fail').length
  const n = count()
  applyHook('lead-fail', { hook_event_name: 'StopFailure', error: 'server_error' })
  assert.equal(count(), n + 1, 'a repeat on a pane already done was not reported again')
  for (const id of ['director', 'front']) {
    track(id, 'hooks')
    applyHook(id, { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
    applyHook(id, { hook_event_name: 'StopFailure', error: 'server_error' })
    assert.equal(last(id)?.status, 'working', id)
  }
  const dir = mkdtempSync(join(tmpdir(), 'aw-stopfail-'))
  assert.ok(JSON.parse(readFileSync(claudeHookSettings(dir, 'lead-fail'), 'utf8')).hooks.StopFailure)
  rmSync(dir, { recursive: true, force: true })
})

test('title stays the first prompt', () => {
  track('p3', 'hooks')
  applyHook('p3', { hook_event_name: 'UserPromptSubmit', prompt: 'First task' })
  applyHook('p3', { hook_event_name: 'UserPromptSubmit', prompt: 'Second task' })
  assert.equal(last('p3')?.title, 'First task')
})

test('hook settings post to the local endpoint, and only the right token is accepted', async () => {
  const dir = join(tmpdir(), `aw-test-${process.pid}`)
  const file = claudeHookSettings(dir, 'p4')
  const settings = JSON.parse(readFileSync(file, 'utf8'))
  const cmd: string = settings.hooks.Stop[0].hooks[0].command
  const url = new URL(cmd.split(' ').pop()!)
  track('p4', 'hooks')
  const post = (path: string, body: object) =>
    new Promise<number>((resolve) => {
      const r = request({ host: url.hostname, port: url.port, path, method: 'POST' }, (res) => resolve(res.statusCode ?? 0))
      r.end(JSON.stringify(body))
    })
  assert.equal(await post(url.pathname, { hook_event_name: 'UserPromptSubmit', prompt: 'Hi' }), 204)
  assert.equal(last('p4')?.status, 'working')
  assert.equal(await post(url.pathname.replace(/^\/[0-9a-f]+/, '/' + '0'.repeat(32)), { hook_event_name: 'Stop' }), 404)
  assert.equal(last('p4')?.status, 'working')
  rmSync(dir, { recursive: true, force: true })
  setTimeout(() => process.exit(0), 50)
})

test('status line runs on Windows PowerShell, never the Store pwsh, and its script is plain ASCII', () => {
  const dir = join(tmpdir(), `aw-test-shell-${process.pid}`)
  const settings = JSON.parse(readFileSync(claudeHookSettings(dir, 'p5'), 'utf8'))
  const cmd: string = settings.statusLine.command
  // A hung Store pwsh froze whole panes (2026-10-30); powershell.exe ships with Windows and is not a Store app.
  assert.match(cmd, /^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File /)
  // Windows PowerShell reads a BOM-less script as ANSI, so any non-ASCII character would come out garbled.
  assert.ok([...readFileSync(join(dir, 'statusline.ps1'), 'utf8')].every((c) => c.charCodeAt(0) < 128))
  // Claude Code's PowerShell tool also starts pwsh; a hung pwsh froze a pane mid-tool (2026-11-01). Panes keep Git Bash.
  assert.equal(settings.env.CLAUDE_CODE_USE_POWERSHELL_TOOL, '0')
  rmSync(dir, { recursive: true, force: true })
})

test('plan limits are saved, reloaded after a restart, and dropped once their window resets', async () => {
  const { applyStatusLine, loadPlanLimits, planLimits } = await import('../src/main/status.ts')
  const dir = mkdtempSync(join(tmpdir(), 'aw-limits-'))
  const file = join(dir, 'plan-limits.json')
  loadPlanLimits(file)
  const now = Date.now()
  const fiveReset = Math.floor(now / 1000) + 3600
  const weekReset = Math.floor(now / 1000) + 5 * 86400
  applyStatusLine('none', { rate_limits: { five_hour: { used_percentage: 4, resets_at: fiveReset }, seven_day: { used_percentage: 59, resets_at: weekReset } } })
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.fiveHour.usedPct, 4)
  assert.equal(saved.sevenDay.resetsAt, weekReset * 1000)
  // A fresh start reads the saved reading back.
  writeFileSync(file, JSON.stringify({ ...saved, at: 123 }))
  loadPlanLimits(file)
  assert.equal(planLimits(now)?.at, 123)
  // After the 5-hour window resets, only the weekly figure is still true.
  const later = planLimits(fiveReset * 1000 + 1)
  assert.equal(later?.fiveHour, null)
  assert.equal(later?.sevenDay?.usedPct, 59)
  assert.equal(planLimits(weekReset * 1000 + 1), null)
})

test('a Stop on a pane that is already done is reported again, so its turn is still read', () => {
  track('p-dup', 'hooks')
  applyHook('p-dup', { hook_event_name: 'Stop' })
  const count = () => updates.filter((u) => u.id === 'p-dup').length
  const n = count()
  applyHook('p-dup', { hook_event_name: 'Stop' })
  assert.equal(count(), n + 1)
  assert.equal(last('p-dup')?.status, 'done')
  // Other repeats stay dropped.
  applyHook('p-dup', { hook_event_name: 'Notification', message: 'Claude is waiting for your input' })
  assert.equal(count(), n + 1)
})

test('turnEnded: a Stop with background work running is working but ended; tool use clears it', () => {
  track('p-te', 'hooks')
  applyHook('p-te', { hook_event_name: 'SessionStart' })
  assert.equal(last('p-te')?.turnEnded, false)
  applyHook('p-te', { hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  assert.equal(last('p-te')?.turnEnded, false)
  applyHook('p-te', { hook_event_name: 'Stop', background_tasks: [{ status: 'running' }] })
  assert.equal(last('p-te')?.status, 'working')
  assert.equal(last('p-te')?.turnEnded, true)
  applyHook('p-te', { hook_event_name: 'PreToolUse' })
  assert.equal(last('p-te')?.turnEnded, false)
  applyHook('p-te', { hook_event_name: 'Stop' })
  assert.equal(last('p-te')?.status, 'done')
  assert.equal(last('p-te')?.turnEnded, true)
})

test('toolOpen: null until a tool hook, open on PreToolUse, closed after Post and at turn boundaries; sub-agents never change it', async () => {
  const { getToolOpen } = await import('../src/main/status.ts')
  const id = 'lead-tool'
  track(id, 'hooks')
  assert.equal(getToolOpen(id), null)
  assert.equal(getToolOpen('lead-unknown'), null)
  applyHook(id, { hook_event_name: 'PreToolUse', agent_id: 'a1' })
  assert.equal(getToolOpen(id), null)
  applyHook(id, { hook_event_name: 'PreToolUse' })
  assert.equal(getToolOpen(id), true)
  applyHook(id, { hook_event_name: 'PostToolUse', agent_id: 'a1' })
  assert.equal(getToolOpen(id), true)
  applyHook(id, { hook_event_name: 'PostToolUse' })
  assert.equal(getToolOpen(id), false)
  applyHook(id, { hook_event_name: 'PreToolUse' })
  applyHook(id, { hook_event_name: 'PostToolUseFailure' })
  assert.equal(getToolOpen(id), false)
  for (const event of ['Stop', 'StopFailure', 'UserPromptSubmit', 'SessionStart']) {
    applyHook(id, { hook_event_name: 'PreToolUse' })
    assert.equal(getToolOpen(id), true)
    applyHook(id, { hook_event_name: event, prompt: 'go' })
    assert.equal(getToolOpen(id), false, event)
  }
  const dir = mkdtempSync(join(tmpdir(), 'aw-test-events-'))
  const hooks = JSON.parse(readFileSync(claudeHookSettings(dir, 'p-ev'), 'utf8')).hooks
  assert.ok(hooks.PostToolUse && hooks.PostToolUseFailure)
  rmSync(dir, { recursive: true, force: true })
})

test('a sub-agent tool hook does not clear turnEnded', () => {
  track('p-sub', 'hooks')
  applyHook('p-sub', { hook_event_name: 'Stop', background_tasks: [{ status: 'running' }] })
  assert.equal(last('p-sub')?.turnEnded, true)
  applyHook('p-sub', { hook_event_name: 'PreToolUse', agent_id: 'a1' })
  assert.equal(last('p-sub')?.turnEnded, true)
  applyHook('p-sub', { hook_event_name: 'PreToolUse' })
  assert.equal(last('p-sub')?.turnEnded, false)
})
