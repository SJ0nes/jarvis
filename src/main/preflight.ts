// "This PC": what Jarvis needs installed before it can work. A check that cannot be read says n/a with the reason.
import { execFile } from 'node:child_process'

export interface Check {
  id: 'node' | 'git' | 'claude' | 'login'
  label: string
  state: 'ok' | 'fail' | 'n/a'
  detail: string
  /** What to do about it; absent when the check passed. */
  fix?: string
}

/** One command's end: its exit code and output, or a null code and why it never gave one. */
export interface Ran {
  code: number | null
  out: string
  why?: string
}
export type Run = (args: string[]) => Promise<Ran>

// Through cmd.exe, as core.ts does, so a .cmd shim on PATH is found too. The error object and stderr are dropped:
// nothing a command prints is logged (`claude auth status` holds account details).
const run: Run = (args) =>
  new Promise((done) => {
    execFile('cmd.exe', ['/d', '/c', ...args], { timeout: 20000, windowsHide: true }, (err, out) => {
      if (!err) done({ code: 0, out })
      else if (typeof err.code === 'number') done({ code: err.code, out })
      else done({ code: null, out: '', why: err.killed ? 'it did not answer within 20 seconds' : `it could not be run (${err.code ?? 'unknown error'})` })
    })
  })

const FIX = {
  node: 'In PowerShell: winget install OpenJS.NodeJS.LTS',
  git: 'In PowerShell: winget install Git.Git',
  claude: 'In PowerShell: irm https://claude.ai/install.ps1 | iex   then: claude auth login',
  login: 'In PowerShell: claude auth login'
}
const LABEL = { node: 'Node.js 24.2 or later', git: 'Git', claude: 'Claude Code', login: 'Claude Code signed in' }

const result = (id: Check['id'], state: Check['state'], detail: string, fix: string = FIX[id]): Check => ({ id, label: LABEL[id], state, detail, ...(state === 'ok' ? {} : { fix }) })
const unread = (id: Check['id'], why: string): Check => result(id, 'n/a', `n/a: ${why}`)

/** Whether a program is on PATH (`where`, which answers the same in every language) and its version line. */
async function installed(id: 'node' | 'git' | 'claude', exec: Run): Promise<Check> {
  const found = await exec(['where', id])
  if (found.code === 1) return result(id, 'fail', 'Not found on this PC.')
  if (found.code !== 0) return unread(id, `looking for ${id} failed: ${found.why ?? `exit code ${found.code}`}`)
  const v = await exec([id, '--version'])
  const line = v.out.trim().split(/\r?\n/)[0] ?? ''
  if (v.code !== 0 || !line) return unread(id, `${id} --version failed: ${v.why ?? `exit code ${v.code}`}`)
  return result(id, 'ok', line)
}

export async function checkNode(exec: Run = run): Promise<Check> {
  const c = await installed('node', exec)
  if (c.state !== 'ok') return c
  const v = /^v(\d+)\.(\d+)\./.exec(c.detail)
  if (!v) return unread('node', 'node --version gave no version number')
  const [major, minor] = [Number(v[1]), Number(v[2])]
  return major > 24 || (major === 24 && minor >= 2) ? c : result('node', 'fail', `${c.detail} is too old.`)
}

/** Reads `claude auth status --json`, which exits 1 when signed out. Only loggedIn is kept. */
export function parseLogin(r: Ran): Check {
  let loggedIn: unknown
  try {
    loggedIn = (JSON.parse(r.out) as { loggedIn?: unknown }).loggedIn
  } catch {
    /* judged below; the output is never repeated */
  }
  if (loggedIn === true) return result('login', 'ok', 'Signed in.')
  if (loggedIn === false) return result('login', 'fail', 'Not signed in.')
  return result('login', 'n/a', `n/a: claude auth status gave no readable answer (${r.why ?? `exit code ${r.code}`})`, 'In PowerShell: claude update   then: claude auth login')
}

export async function preflight(exec: Run = run): Promise<Check[]> {
  const [node, git, claude] = await Promise.all([checkNode(exec), installed('git', exec), installed('claude', exec)])
  const login = claude.state === 'ok' ? parseLogin(await exec(['claude', 'auth', 'status', '--json'])) : unread('login', 'Claude Code has to be working first')
  return [node, git, claude, login]
}

export const allOk = (checks: Check[]): boolean => checks.every((c) => c.state === 'ok')
