// Session host: starts Claude Code sessions in pseudo-terminals, types into them and ends them.
// Phase 1 measurements chose this over `claude --bg`: a message typed into a running session reuses the
// prompt cache (about 250 new tokens), where stopping and resuming a background session re-writes about 13,000.
import { constants, setPriority } from 'node:os'
import * as pty from 'node-pty'
import { assignProcess, closeJob, createJob, terminateJob, type Job } from './jobs.ts'

export interface SessionSpec {
  /** Jarvis's own id for the session: letters, digits and dashes. */
  id: string
  /** Shown on screen and used as the Remote Control name for the Director. */
  name: string
  cwd: string
  /** Command and arguments. Defaults to Claude Code; tests pass a stand-in. */
  command?: { file: string; args: string[] }
  /** Run the session and everything it starts below normal priority, so the app and voice get the CPU first. */
  lowPriority?: boolean
}

export interface HostDeps {
  onData?: (id: string, data: string) => void
  /** `requested`: Jarvis or the user asked it to end (stop); otherwise it died on its own. `tail`: its last output. */
  onExit?: (id: string, code: number, why: { requested: boolean; tail: string }) => void
  /** Windows Job Objects; off in tests that run without them. */
  jobs?: boolean
}

interface Session {
  spec: SessionSpec
  term: pty.IPty
  job: Job | null
  chunks: string[]
  length: number
  /** Every character the session has printed, so a reader can ask for the output after a point. */
  total: number
  exited: Promise<number>
  /** stop() was called, so the end is not a surprise. */
  stopping: boolean
}

const KEEP = 200_000
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The arguments that start Claude Code for one session. */
export function claudeArgs(o: { model: string; effort?: string; settingsFile: string; mcpConfig?: string; remoteName?: string; browser?: boolean; strictMcp?: boolean; pluginDir?: string }): string[] {
  const args = ['--model', o.model, '--settings', o.settingsFile]
  // Leads run in a terminal nobody watches, so the extension's per-site prompt would stall them; the guard's refusal still runs first.
  if (o.browser) args.push('--chrome', '--allowedTools', 'mcp__claude-in-chrome__*')
  // Drops the claude.ai connectors and their tool lists; --mcp-config and --chrome servers stay.
  if (o.strictMcp) args.push('--strict-mcp-config')
  if (o.effort) args.push('--effort', o.effort)
  // Extra agent types come as a plugin folder: interactive claude takes --agents only as inline JSON, which would not survive cmd.exe.
  if (o.pluginDir) args.push('--plugin-dir', o.pluginDir)
  if (o.mcpConfig) args.push('--mcp-config', o.mcpConfig)
  if (o.remoteName) args.push('--remote-control', o.remoteName)
  return args
}

/** Mail services a connector or a project's own MCP server might be named after. */
const MAIL_SERVERS = [
  'Gmail', 'Google_Mail', 'Outlook', 'Microsoft_Outlook', 'Outlook_Mail', 'Microsoft_365', 'Office_365', 'Microsoft_Exchange',
  'Yahoo_Mail', 'iCloud_Mail', 'Proton_Mail', 'ProtonMail', 'Fastmail', 'Superhuman', 'Zoho_Mail', 'Mail'
]

/**
 * Deny rules for every session, in the documented `mcp__<server>` form (a server name may not hold a glob). A mail
 * server under a name not listed here is refused by the guard's mailTool check instead.
 */
export const MAIL_DENY: string[] = MAIL_SERVERS.flatMap((s) => [`mcp__claude_ai_${s}`, `mcp__${s}`, `mcp__${s.toLowerCase()}`]).filter((r, i, all) => all.indexOf(r) === i)

/**
 * Settings that limit a session's MCP tools: claude.ai connectors are off unless the session was started with
 * `connectors`, and the mail servers are denied either way. Sub-agents inherit both (permission rules carry down).
 */
export function connectorSettings(connectors: boolean): { disableClaudeAiConnectors?: true; permissions: { deny: string[] } } {
  return { ...(connectors ? {} : { disableClaudeAiConnectors: true as const }), permissions: { deny: [...MAIL_DENY] } }
}

/**
 * The environment a session starts with. A Claude Code session marks its children with CLAUDE_CODE_CHILD_SESSION,
 * which turns transcript saving off in them; Jarvis reads transcripts, so the marker never passes on.
 */
export function sessionEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && k !== 'CLAUDE_CODE_CHILD_SESSION') env[k] = v
  return env
}

export function createHost(deps: HostDeps = {}) {
  const sessions = new Map<string, Session>()

  function start(spec: SessionSpec, claude?: string[]): void {
    if (sessions.has(spec.id)) throw new Error(`session ${spec.id} is already running`)
    // claude is a .cmd shim on Windows, so it is started through cmd.exe.
    const cmd = spec.command ?? { file: 'cmd.exe', args: ['/d', '/c', 'claude', ...(claude ?? [])] }
    const term = pty.spawn(cmd.file, cmd.args, { name: 'xterm-256color', cols: 160, rows: 48, cwd: spec.cwd, env: sessionEnv() })
    // Set at once, before the session has children: Windows children of a below-normal process start below normal.
    // A pid of 0 would mean Jarvis itself.
    if (spec.lowPriority && term.pid > 0) {
      try {
        setPriority(term.pid, constants.priority.PRIORITY_BELOW_NORMAL)
      } catch {
        /* it runs at normal priority */
      }
    }
    let job: Job | null = null
    if (deps.jobs !== false) {
      try {
        job = createJob(`jarvis-${spec.id}-${term.pid}`)
        if (!assignProcess(job, term.pid)) {
          closeJob(job)
          job = null
        }
      } catch {
        job = null
      }
    }
    let done: (code: number) => void = () => {}
    const exited = new Promise<number>((r) => (done = r))
    const s: Session = { spec, term, job, chunks: [], length: 0, total: 0, exited, stopping: false }
    sessions.set(spec.id, s)
    term.onData((d) => {
      s.chunks.push(d)
      s.length += d.length
      s.total += d.length
      while (s.chunks.length > 1 && s.length - s.chunks[0].length >= KEEP) s.length -= s.chunks.shift()!.length
      deps.onData?.(spec.id, d)
    })
    term.onExit(({ exitCode }) => {
      if (s.job) closeJob(s.job)
      sessions.delete(spec.id)
      done(exitCode)
      deps.onExit?.(spec.id, exitCode, { requested: s.stopping, tail: s.chunks.join('').slice(-600) })
    })
  }

  /** Raw keystrokes; false once the session is gone. */
  function write(id: string, data: string): boolean {
    const s = sessions.get(id)
    if (!s) return false
    try {
      s.term.write(data)
      return true
    } catch {
      return false
    }
  }

  /** Types a message and presses Enter as a separate keystroke, so Claude Code takes it as typing, not a paste. */
  async function send(id: string, text: string, keyGap = 300): Promise<boolean> {
    const line = text.replace(/\r?\n/g, ' ').trim()
    if (!line || !write(id, line)) return false
    // A long message arrives as a paste; give the terminal time to take it in before Enter, and press Enter once
    // more for a long one, since an Enter that lands while the paste is still being read is lost. A second Enter
    // on an empty prompt does nothing.
    await sleep(Math.max(keyGap, Math.min(2500, 300 + line.length / 4)))
    if (!write(id, '\r')) return false
    if (line.length > 400) {
      await sleep(1500)
      write(id, '\r')
    }
    return true
  }

  /** Asks the session to end with /exit; ends its whole process tree if it has not gone after `graceMs`. */
  async function stop(id: string, graceMs = 8000): Promise<void> {
    const s = sessions.get(id)
    if (!s) return
    s.stopping = true
    await send(id, '/exit')
    const ended = await Promise.race([s.exited.then(() => true), sleep(graceMs).then(() => false)])
    if (ended) return
    if (s.job) terminateJob(s.job)
    try {
      s.term.kill()
    } catch {
      /* already gone */
    }
  }

  const output = (id: string): string => (sessions.get(id)?.chunks.join('') ?? '').slice(-KEEP)

  return {
    start,
    write,
    send,
    stop,
    running: (id: string): boolean => sessions.has(id),
    list: (): SessionSpec[] => [...sessions.values()].map((s) => s.spec),
    pid: (id: string): number | null => sessions.get(id)?.term.pid ?? null,
    /** Each running session's Job Object name, for the resource monitor. */
    jobs: (): { id: string; job: string }[] => [...sessions.values()].filter((s) => s.job).map((s) => ({ id: s.spec.id, job: s.job!.name })),
    output,
    /** Count of characters printed so far, for `since`. */
    mark: (id: string): number => sessions.get(id)?.total ?? 0,
    /** Output printed after a mark (as much as is still kept). */
    since: (id: string, mark: number): string => {
      const s = sessions.get(id)
      if (!s || s.total <= mark) return ''
      return output(id).slice(-(s.total - mark))
    },
    exited: (id: string): Promise<number> | null => sessions.get(id)?.exited ?? null
  }
}

export type Host = ReturnType<typeof createHost>
