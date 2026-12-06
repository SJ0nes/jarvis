// Runs `claude auth status` for the login check. Its output holds account fields: it goes to the parser and
// nowhere else, so nothing here logs, and every reason is a fixed string.
import { spawn } from 'node:child_process'
import type { LoginStatus } from './claudeLogin.ts'
import { sessionEnv } from './host.ts'
import { assignProcess, closeJob, createJob, terminateJob, type Job } from './jobs.ts'

/** Starts one `claude auth status`. `done` rejects if it could not be started; `kill` ends it and everything it started. */
export type AuthRunner = () => { done: Promise<{ code: number | null; stdout: string }>; kill: () => void }

const TIMEOUT_MS = 15_000

const runAuthStatus: AuthRunner = () => {
  // claude is a .cmd shim on Windows, so it is started through cmd.exe.
  const child = spawn('cmd.exe', ['/d', '/c', 'claude', 'auth', 'status'], { env: sessionEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  // Killing cmd.exe alone would leave claude running, so the whole tree goes into a job.
  let job: Job | null = null
  if (child.pid) {
    try {
      job = createJob(`jarvis-auth-${child.pid}`)
      if (!assignProcess(job, child.pid)) {
        closeJob(job)
        job = null
      }
    } catch {
      job = null
    }
  }
  const done = new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (s: string) => (stdout += s))
    child.on('error', reject)
    child.on('close', (code) => {
      if (job) closeJob(job)
      job = null
      resolve({ code, stdout })
    })
  })
  return {
    done,
    kill: () => {
      if (job) terminateJob(job)
      else child.kill()
    }
  }
}

/** The login state as `parse` reads it, or {na} when there is nothing to read. Never rejects. */
export async function probeLogin(parse: (stdout: string) => LoginStatus, run: AuthRunner = runAuthStatus): Promise<LoginStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const proc = run()
    const timedOut = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), TIMEOUT_MS)))
    const ended = await Promise.race([proc.done, timedOut]).catch(() => undefined)
    if (ended === undefined) return { na: 'claude auth status could not be run' }
    if (ended === null) {
      try {
        proc.kill()
      } catch {
        /* the answer is still that it timed out */
      }
      return { na: 'claude auth status timed out' }
    }
    // A non-zero exit still goes to the parser: logged out may exit non-zero.
    if (!ended.stdout.trim()) return { na: 'claude auth status gave no output' }
    try {
      return parse(ended.stdout)
    } catch {
      return { na: 'claude auth status could not be read' }
    }
  } catch {
    return { na: 'claude auth status could not be run' }
  } finally {
    clearTimeout(timer)
  }
}
