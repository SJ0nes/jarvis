// Status service: decides whether each Jarvis session is working, waiting for an answer, done or idle. Adapted from an earlier app.
// Claude Code panes report through hooks posting to a local HTTP endpoint (random port, secret token in the path).
// Plain terminals use an output-activity watcher.
import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ClaudeUsage, PaneStatus, PlanLimit, StatusUpdate } from '../shared/types'

type Emit = (u: StatusUpdate) => void

interface Track {
  status: PaneStatus
  title?: string
  lastOutput: number
  lastInput: number
  kind: 'hooks' | 'activity'
  sessionId?: string
  /** Background shells and agents still running after the last turn ended. */
  background: number
  /** The last turn has ended (Stop); false again once a prompt or tool use shows a turn running. */
  turnEnded: boolean
  /** Claude Code's transcript for the pane's conversation, from hook and status-line payloads. */
  transcript?: string
  /** The main session has a tool call open (PreToolUse seen, no PostToolUse yet); null until a tool hook has been seen. */
  toolOpen: boolean | null
}

const tracks = new Map<string, Track>()
const token = randomBytes(16).toString('hex')
let port = 0
let server: Server | null = null
let emit: Emit = () => {}
let sessionStarted: (id: string, source: string) => void = () => {}

/** Called when a Claude Code pane's session starts; source is 'startup', 'resume', 'clear' or 'compact'. */
export function onSessionStart(cb: (id: string, source: string) => void): void {
  sessionStarted = cb
}
let limits: ClaudeUsage['limits'] = null
let limitsFile: string | null = null

/** `force` re-emits an unchanged status: a Stop on a pane already done must still make core read the turn. */
function set(id: string, patch: Partial<StatusUpdate> & { status: PaneStatus; force?: boolean; turnEnded?: boolean }): void {
  const t = tracks.get(id)
  if (!t) return
  const titleChanged = patch.title !== undefined && patch.title !== t.title
  const sessionChanged = patch.sessionId !== undefined && patch.sessionId !== t.sessionId
  const backgroundChanged = patch.background !== undefined && patch.background !== t.background
  const endedChanged = patch.turnEnded !== undefined && patch.turnEnded !== t.turnEnded
  if (!patch.force && t.status === patch.status && !titleChanged && !patch.message && !sessionChanged && !backgroundChanged && !endedChanged) return
  t.status = patch.status
  if (patch.title !== undefined) t.title = patch.title
  if (patch.sessionId !== undefined) t.sessionId = patch.sessionId
  if (patch.background !== undefined) t.background = patch.background
  if (patch.turnEnded !== undefined) t.turnEnded = patch.turnEnded
  emit({ id, status: t.status, title: t.title, message: patch.message, sessionId: t.sessionId, background: t.background, turnEnded: t.turnEnded })
}

/** Turns one Claude Code hook event into a status change. */
export function applyHook(id: string, body: Record<string, unknown>): void {
  const event = String(body.hook_event_name ?? '')
  const t = tracks.get(id)
  if (!t) return
  if (typeof body.session_id === 'string' && body.session_id !== t.sessionId) set(id, { status: t.status, sessionId: body.session_id })
  if (typeof body.transcript_path === 'string' && body.transcript_path) t.transcript = body.transcript_path
  switch (event) {
    case 'SessionStart':
      t.toolOpen = false
      set(id, { status: 'idle', turnEnded: false })
      sessionStarted(id, String(body.source ?? ''))
      break
    case 'UserPromptSubmit': {
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
      t.toolOpen = false
      // The card title is the first prompt the agent receives.
      set(id, { status: 'working', background: 0, turnEnded: false, title: t.title ?? (prompt ? firstLine(prompt) : undefined) })
      break
    }
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      // A sub-agent's tool use says nothing about the lead's own turn.
      if (typeof body.agent_id === 'string' && body.agent_id) break
      t.toolOpen = event === 'PreToolUse'
      set(id, { status: 'working', turnEnded: false })
      break
    case 'Notification': {
      const type = String(body.notification_type ?? '')
      const message = typeof body.message === 'string' ? body.message : ''
      // The "waiting for your input" reminder after a finished turn is not a new request.
      const idleReminder = type === 'idle_prompt' || /waiting for your input/i.test(message)
      if (!idleReminder) set(id, { status: 'needs', message: message || 'Claude Code needs your response' })
      break
    }
    case 'Stop': {
      // The turn ended, but background shells or agents it started may still be running. Claude Code wakes up
      // when they finish and ends that turn with another Stop, so the pane stays working until the list is empty.
      const background = runningBackground(body)
      t.toolOpen = false
      set(id, background ? { status: 'working', background, turnEnded: true } : { status: 'done', background: 0, turnEnded: true, force: true })
      break
    }
    case 'StopFailure':
      // Claude Code fires this instead of Stop when an API error ends the turn; it lists no background tasks.
      // Leads only: the Director and the front voice are left as they were.
      if (!id.startsWith('lead-') || (typeof body.agent_id === 'string' && body.agent_id)) break
      t.toolOpen = false
      set(id, { status: 'done', background: 0, turnEnded: true, force: true })
      break
    case 'SubagentStop': {
      // A sub-agent finishing never ends the turn: only update the count while the pane waits on background work.
      if (t.background > 0 && Array.isArray(body.background_tasks)) set(id, { status: t.status, background: runningBackground(body) })
      break
    }
    case 'SessionEnd':
      set(id, { status: 'idle', background: 0 })
      break
  }
}

/** One status-line payload: the conversation's transcript and the plan limits Claude Code received. */
export function applyStatusLine(id: string, body: Record<string, unknown>): void {
  const t = tracks.get(id)
  if (t && typeof body.transcript_path === 'string' && body.transcript_path) t.transcript = body.transcript_path
  const rl = body.rate_limits as Record<string, unknown> | undefined
  if (!rl || typeof rl !== 'object') return
  const limit = (v: unknown): PlanLimit | null => {
    const o = v as { used_percentage?: unknown; resets_at?: unknown } | undefined
    if (!o || typeof o.used_percentage !== 'number' || !Number.isFinite(o.used_percentage)) return null
    // resets_at is Unix seconds.
    const r = typeof o.resets_at === 'number' && Number.isFinite(o.resets_at) ? o.resets_at * 1000 : null
    return { usedPct: o.used_percentage, resetsAt: r }
  }
  const fiveHour = limit(rl.five_hour)
  const sevenDay = limit(rl.seven_day)
  if (!fiveHour && !sevenDay) return
  limits = { fiveHour, sevenDay, at: Date.now() }
  if (limitsFile) {
    try {
      writeFileSync(limitsFile, JSON.stringify(limits))
    } catch {
      /* keep the reading in memory only */
    }
  }
}

/** Loads the last saved reading, so the limits show straight after a restart (with their "as of" time). */
export function loadPlanLimits(file: string): void {
  limitsFile = file
  try {
    const l = JSON.parse(readFileSync(file, 'utf8')) as ClaudeUsage['limits']
    if (l && typeof l.at === 'number') limits = l
  } catch {
    /* no saved reading yet */
  }
}

/**
 * Newest plan limits from any Claude pane, or null before the first reading. A window whose reset time has
 * passed is dropped: its usage has started again from zero and the new figure is not known yet.
 */
export function planLimits(now = Date.now()): ClaudeUsage['limits'] {
  if (!limits) return null
  const live = (l: PlanLimit | null): PlanLimit | null => (l && (l.resetsAt === null || l.resetsAt > now) ? l : null)
  const fiveHour = live(limits.fiveHour)
  const sevenDay = live(limits.sevenDay)
  return fiveHour || sevenDay ? { fiveHour, sevenDay, at: limits.at } : null
}

/** Transcript of each Claude pane's conversation (null until Claude Code reports it). */
export function transcripts(): { id: string; transcript: string | null }[] {
  return [...tracks].filter(([, t]) => t.kind === 'hooks').map(([id, t]) => ({ id, transcript: t.transcript ?? null }))
}

/** Running entries in a Stop or SubagentStop payload's `background_tasks`; 0 when the field is absent (older CLIs). */
function runningBackground(body: Record<string, unknown>): number {
  const list = body.background_tasks
  if (!Array.isArray(list)) return 0
  return list.filter((b) => {
    const s = (b as { status?: unknown } | null)?.status
    return s === undefined || s === 'running' || s === 'pending'
  }).length
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? text
  return line.length > 140 ? line.slice(0, 139) + '…' : line
}

export async function startStatusService(onUpdate: Emit): Promise<void> {
  emit = onUpdate
  server = createServer((req, res) => {
    // Jarvis's session ids are names such as "director" and "lead-shop-app", not numbered ids such as p1, p2.
    const m = /^\/([0-9a-f]{32})\/(hook|statusline)\/([a-z][a-z0-9-]{0,60})$/.exec(req.url ?? '')
    if (req.method !== 'POST' || !m || m[1] !== token) {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 1_000_000) req.destroy()
    })
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}')
        if (m[2] === 'hook') applyHook(m[3], body)
        else applyStatusLine(m[3], body)
      } catch {
        /* malformed hook payload: ignore */
      }
      res.writeHead(204).end()
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  port = typeof addr === 'object' && addr ? addr.port : 0
  setInterval(tickActivity, 500)
}

/**
 * Status-line script for Claude panes. It posts Claude Code's status-line JSON (which carries the plan limits) to
 * this service, then prints the user's own status line if they have one, otherwise the limits.
 */
const STATUSLINE_PS1 = `param([string]$Url, [string]$Chain = '')
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$raw = [Console]::In.ReadToEnd()
try { Invoke-RestMethod -Uri $Url -Method Post -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($raw)) -TimeoutSec 2 | Out-Null } catch {}
if ($Chain) {
  $cmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Chain))
  $psi = [Diagnostics.ProcessStartInfo]::new('cmd.exe', "/d /s /c \`"$cmd\`"")
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.UseShellExecute = $false
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  $p = [Diagnostics.Process]::Start($psi)
  $p.StandardInput.Write($raw)
  $p.StandardInput.Close()
  $out = $p.StandardOutput.ReadToEnd()
  $null = $p.WaitForExit(5000)
  [Console]::Out.Write($out)
} else {
  try { $j = $raw | ConvertFrom-Json } catch { exit 0 }
  $parts = @()
  if ($null -ne $j.rate_limits.five_hour.used_percentage) { $parts += ('5h {0:N0}%' -f $j.rate_limits.five_hour.used_percentage) }
  if ($null -ne $j.rate_limits.seven_day.used_percentage) { $parts += ('7d {0:N0}%' -f $j.rate_limits.seven_day.used_percentage) }
  [Console]::Out.Write(($parts -join " $([char]0x00B7) "))
}
`

/** The status-line command from the user's own Claude settings, so panes keep showing it. */
function userStatusLine(): string | null {
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
    const s = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { statusLine?: { type?: string; command?: string } }
    return s.statusLine?.type === 'command' && typeof s.statusLine.command === 'string' && s.statusLine.command.trim() ? s.statusLine.command : null
  } catch {
    return null
  }
}

/**
 * Writes a settings file for one Claude Code pane whose hooks and status line post to this service.
 * Loaded with `claude --settings <file>`, so the user's own Claude settings are untouched.
 */
export function claudeHookSettings(dir: string, id: string): string {
  const base = `http://127.0.0.1:${port}/${token}`
  const command = `curl -s -m 2 -X POST -H "Content-Type: application/json" --data-binary @- ${base}/hook/${id}`
  const hook = [{ hooks: [{ type: 'command', command, timeout: 5 }] }]
  const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'StopFailure', 'SubagentStop', 'SessionEnd']
  mkdirSync(dir, { recursive: true })
  const script = join(dir, 'statusline.ps1')
  writeFileSync(script, STATUSLINE_PS1, 'utf8')
  const chain = userStatusLine()
  // Windows PowerShell, never the Store pwsh: a hung Store pwsh froze whole panes (2026-10-30).
  const statusCommand = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script.replace(/\\/g, '/')}" -Url ${base}/statusline/${id}${chain ? ` -Chain ${Buffer.from(chain, 'utf8').toString('base64')}` : ''}`
  const settings = {
    hooks: Object.fromEntries(events.map((e) => [e, hook])),
    statusLine: { type: 'command', command: statusCommand },
    // Claude Code's PowerShell tool starts pwsh too, and a hung pwsh froze a pane mid-tool (2026-11-01). Git Bash stays.
    env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' },
  }
  const file = join(dir, `${id}.json`)
  // Holds a secret URL: owner-only where the OS supports it; %APPDATA% is already limited to this user.
  writeFileSync(file, JSON.stringify(settings, null, 2), { mode: 0o600 })
  return file
}

export function getStatus(id: string): { status: PaneStatus; title?: string } | null {
  const t = tracks.get(id)
  return t ? { status: t.status, title: t.title } : null
}

/** Whether the pane's main session has a tool call open: null when no tool hook has been seen (or the pane is unknown). */
export function getToolOpen(id: string): boolean | null {
  return tracks.get(id)?.toolOpen ?? null
}

export function track(id: string, kind: Track['kind']): void {
  tracks.set(id, { status: 'idle', lastOutput: 0, lastInput: 0, kind, background: 0, turnEnded: false, toolOpen: null })
  emit({ id, status: 'idle', turnEnded: false })
}

export function untrack(id: string): void {
  tracks.delete(id)
}

export function noteOutput(id: string): void {
  const t = tracks.get(id)
  if (t) t.lastOutput = Date.now()
}

export function noteInput(id: string): void {
  const t = tracks.get(id)
  if (t) t.lastInput = Date.now()
}

/** Terminals: working while output keeps arriving that is not just the echo of typing. */
function tickActivity(): void {
  const now = Date.now()
  for (const [id, t] of tracks) {
    if (t.kind !== 'activity') continue
    const recentOutput = now - t.lastOutput < 1500
    const echoOnly = t.lastOutput - t.lastInput < 300
    const next: PaneStatus = recentOutput && !echoOnly ? 'working' : 'idle'
    if (next !== t.status) set(id, { status: next })
  }
}
