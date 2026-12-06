// Runs `claude auth login` in a pseudo-terminal for the login panel: finds the sign-in link, types the code in,
// and asks auth status how it went. The terminal's output and the code are never logged, kept or passed on.
import * as pty from 'node-pty'
import type { LoginStatus } from './claudeLogin.ts'
import { sessionEnv } from './host.ts'

export interface LoginState {
  step: 'idle' | 'starting' | 'link' | 'checking' | 'done' | 'failed'
  url: string | null
  /** A fixed sentence written here, never anything the CLI or an error said. */
  reason: string | null
}

type LoginPty = Pick<pty.IPty, 'write' | 'kill'> & {
  onData: (listener: (data: string) => void) => void
  onExit: (listener: (e: { exitCode: number }) => void) => void
}

export interface LoginRunDeps {
  spawn?: (file: string, args: string[], options: pty.IPtyForkOptions) => LoginPty
  probe: () => Promise<LoginStatus>
  onChange: (state: LoginState) => void
}

const TIMEOUT = 10 * 60_000
/** Wide enough that the sign-in link is never wrapped. */
const COLS = 4000
const KEEP = 16_000
const MAX_CODE = 1024
const HOSTS = ['claude.ai', 'claude.com', 'anthropic.com']

function signInUrl(candidate: string): string | null {
  try {
    const u = new URL(candidate)
    if (u.protocol !== 'https:' || u.username || u.password) return null
    return HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`)) ? u.href : null
  } catch {
    return null
  }
}

/* eslint-disable no-control-regex */
function findUrl(output: string): string | null {
  // An escape sequence still arriving must not look like the end of a link.
  const whole = output.replace(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/, '')
  // OSC 8 links carry their target inside the sequence, complete once its terminator is here.
  const linked = [...whole.matchAll(/\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]+)(?:\x07|\x1b\\)/g)].map((m) => m[1])
  const text = whole
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*m/g, '')
    // Anything else (cursor moves, line clears) separates words.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ')
  // A plain link counts only once something follows it, since the next chunk may carry the rest.
  const plain = text.match(/https:\/\/[^\s\x00-\x1f\x7f"'<>]+(?=[\s\x00-\x1f\x7f"'<>])/g) ?? []
  for (const candidate of [...linked, ...plain]) {
    const url = signInUrl(candidate)
    if (url) return url
  }
  return null
}

export function createLoginRun(deps: LoginRunDeps) {
  const spawn = deps.spawn ?? ((file: string, args: string[], options: pty.IPtyForkOptions): LoginPty => pty.spawn(file, args, options))
  let current: LoginState = { step: 'idle', url: null, reason: null }
  let term: LoginPty | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let buffer = ''
  /** Moves on whenever a run starts or is dropped, so late output, exits and probe answers are ignored. */
  let run = 0

  function set(step: LoginState['step'], url: string | null = null, reason: string | null = null): void {
    current = { step, url, reason }
    deps.onChange({ ...current })
  }

  /** Lets go of the process, if there is still one. */
  function release(kill: boolean): void {
    clearTimeout(timer)
    buffer = ''
    const t = term
    term = null
    if (!kill || !t) return
    try {
      t.kill()
    } catch {
      /* already gone */
    }
  }

  function end(step: 'idle' | 'failed', reason: string | null = null): void {
    run++
    release(true)
    set(step, null, reason)
  }

  async function check(mine: number): Promise<void> {
    set('checking')
    let status: LoginStatus | null = null
    try {
      status = await deps.probe()
    } catch {
      /* reported below */
    }
    if (mine !== run) return
    if (status && 'loggedIn' in status && status.loggedIn) set('done')
    else if (status && 'loggedIn' in status) set('failed', null, 'The sign-in ended without logging in.')
    else set('failed', null, 'The sign-in ended, but the login status could not be read.')
  }

  const running = (): boolean => current.step === 'starting' || current.step === 'link' || current.step === 'checking'

  function start(): void {
    if (running()) return
    const mine = ++run
    set('starting')
    if (mine !== run) return
    try {
      // claude is a .cmd shim on Windows, so it is started through cmd.exe.
      const t = spawn('cmd.exe', ['/d', '/c', 'claude', 'auth', 'login'], { name: 'xterm-256color', cols: COLS, rows: 48, cwd: process.cwd(), env: sessionEnv() })
      term = t
      t.onData((d) => {
        if (mine !== run || current.step !== 'starting') return
        buffer = (buffer + d).slice(-KEEP)
        const url = findUrl(buffer)
        if (!url) return
        buffer = ''
        set('link', url)
      })
      t.onExit(({ exitCode }) => {
        if (mine !== run) return
        release(false)
        // A process that failed proves nothing, whatever the status would say afterwards.
        if (exitCode !== 0) return set('failed', null, 'The sign-in ended without logging in.')
        void check(mine)
      })
    } catch {
      end('failed', 'The sign-in could not be started.')
      return
    }
    timer = setTimeout(() => end('failed', 'The sign-in took longer than 10 minutes and was stopped.'), TIMEOUT)
  }

  /** Types the code into the waiting CLI; false if it was refused or could not be written. */
  function submitCode(code: string): boolean {
    const line = code.trim()
    if (current.step !== 'link' || !term || !line || line.length > MAX_CODE || /[\x00-\x1f\x7f-\x9f]/.test(line)) return false
    try {
      term.write(`${line}\r`)
      return true
    } catch {
      // The error is dropped: it could repeat the code.
      end('failed', 'The code could not be passed to the sign-in.')
      return false
    }
  }

  function cancel(): void {
    if (running()) end('idle')
  }

  return { start, submitCode, cancel, state: (): LoginState => ({ ...current }) }
}

export type LoginRun = ReturnType<typeof createLoginRun>
