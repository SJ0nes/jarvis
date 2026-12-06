// Closes the running Jarvis, rebuilds it and opens it again. Run it outside a Claude session:
// node scripts/rebuild.ts (or double-click rebuild-jarvis.cmd).
// Node built-ins only: npm install rewrites node_modules while this runs. Importing it does nothing.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { writeStamp } from './buildStamp.ts'

export type Proc = { pid: number; path: string; commandLine: string; startedAt: number }
export type OpenTask = { taskId: string; lead: string; goal: string }
export type Effects = {
  repo: string
  env: Record<string, string | undefined>
  /** Every electron.exe on the machine. Throws when the list cannot be read. */
  listProcesses: () => Proc[]
  /** Null when the file does not exist. Throws when it cannot be read. */
  readTasks: (file: string) => string | null
  /** Asks the app to close; never forces it. */
  close: (pid: number) => void
  runCommand: (command: string) => void
  backup: () => { restore: () => void; discard: () => void }
  /** The commit now checked out. Throws when git fails. */
  commit: () => string
  /** Writes out/build-stamp.json for the build just made. */
  writeStamp: (commit: string) => void
  spawnApp: (exe: string) => void
  /** Null when there is no terminal to ask on. */
  ask: (question: string) => Promise<string | null>
  sleep: (ms: number) => Promise<void>
  now: () => number
  log: (line: string) => void
}

const CLOSE_WAIT_MS = 90_000
const REOPEN_WAIT_MS = 5_000

export const electronExe = (repo: string): string => join(repo, 'node_modules', 'electron', 'dist', 'electron.exe')

/** This repo's Electron processes; the main ones are those with no --type= on their command line. */
export function jarvisProcesses(all: Proc[], exe: string): { all: Proc[]; main: Proc[] } {
  const ours = all.filter((p) => p.path.toLowerCase() === exe.toLowerCase())
  return { all: ours, main: ours.filter((p) => !p.commandLine.includes('--type=')) }
}

/**
 * Tasks started or queued since `since` that have not ended or been dropped. A retask queues a new taskId, ends the old
 * one and starts the new one once its goal is typed; an extension changes neither. Throws on a bad record, except a
 * last line still being written (no newline after it).
 */
export function openTasks(text: string, since: number): OpenTask[] {
  const open = new Map<string, OpenTask>()
  const lines = text.split('\n')
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue
    let r: Record<string, unknown>
    try {
      r = JSON.parse(line)
      if (typeof r?.kind !== 'string') throw new Error('no kind')
    } catch {
      if (i === lines.length - 1) continue
      throw new Error(`line ${i + 1} is not a task record`)
    }
    if (!['task-queued', 'task-start', 'task-end', 'task-dropped'].includes(r.kind as string)) continue
    if (typeof r.taskId !== 'string') throw new Error(`line ${i + 1} has no taskId`)
    if (r.kind === 'task-end' || r.kind === 'task-dropped') {
      open.delete(r.taskId)
      continue
    }
    const at = Date.parse(String(r.at))
    if (Number.isNaN(at)) throw new Error(`line ${i + 1} has no time`)
    if (at >= since) open.set(r.taskId, { taskId: r.taskId, lead: String(r.lead), goal: String(r.goal) })
  }
  return [...open.values()]
}

const short = (goal: string): string => {
  const first = goal.split('\n')[0].replace(/\p{Cc}/gu, ' ')
  return first.length > 80 ? `${first.slice(0, 77)}...` : first
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** True when it is fine to close Jarvis: no open task, or the user typed yes. */
async function mayClose(fx: Effects, since: number): Promise<boolean> {
  let warning: string
  try {
    const dataDir = fx.env.JARVIS_USER_DATA || (fx.env.APPDATA ? join(fx.env.APPDATA, 'jarvis') : '')
    if (!dataDir) throw new Error('neither JARVIS_USER_DATA nor APPDATA is set')
    const text = fx.readTasks(join(dataDir, 'tasks.jsonl'))
    const tasks = text === null ? [] : openTasks(text, since)
    if (!tasks.length) return true
    warning = `Leads still have open tasks:\n${tasks.map((t) => `  ${t.lead}: ${short(t.goal)}`).join('\n')}`
  } catch (e) {
    warning = `Cannot tell whether any lead has an open task: ${message(e)}`
  }
  fx.log(warning)
  return (await fx.ask('Closing Jarvis interrupts them. Type yes to go on: '))?.trim() === 'yes'
}

/** Returns the exit code. */
export async function run(fx: Effects): Promise<number> {
  if (fx.env.CLAUDECODE) {
    fx.log('Not started: this is a Claude session, and closing Jarvis would kill it. Run it from your own terminal or double-click rebuild-jarvis.cmd.')
    return 1
  }
  const exe = electronExe(fx.repo)
  const running = (): ReturnType<typeof jarvisProcesses> => jarvisProcesses(fx.listProcesses(), exe)
  const fail = (step: string, why: unknown, state: string, todo: string): number => {
    fx.log(`FAILED at "${step}": ${message(why)}\n${state} ${todo}`)
    return 1
  }

  try {
    const found = running()
    if (found.all.length) {
      if (!found.main.length) throw new Error('Jarvis processes are left over with no main one')
      if (!(await mayClose(fx, Math.min(...found.main.map((p) => p.startedAt))))) {
        fx.log('Stopped: nothing was closed and nothing was rebuilt.')
        return 1
      }
      fx.log('Closing Jarvis...')
      for (const p of found.main) fx.close(p.pid)
      const deadline = fx.now() + CLOSE_WAIT_MS
      for (;;) {
        // A process exiting mid-query can have no path or start time, so a failed query is retried, never read as closed.
        let failed: { error: unknown } | undefined
        try {
          if (!running().all.length) break
        } catch (error) {
          failed = { error }
        }
        if (fx.now() >= deadline) throw failed ? failed.error : new Error(`Jarvis was still running after ${CLOSE_WAIT_MS / 1000} seconds`)
        await fx.sleep(1000)
      }
    }
  } catch (e) {
    return fail('close', e, 'Nothing was rebuilt.', 'Close Jarvis yourself (or end it in Task Manager), then run this again.')
  }

  const again = 'Jarvis was left closed.'
  try {
    fx.log('Running npm install...')
    fx.runCommand('npm install')
  } catch (e) {
    return fail('npm install', e, again, 'Fix the error above, then run this again.')
  }

  try {
    fx.log('Running npm run build...')
    const backup = fx.backup()
    try {
      fx.runCommand('npm run build')
    } catch (e) {
      try {
        backup.restore()
      } catch (r) {
        return fail('npm run build', e, again, `The previous build could not be put back (${message(r)}); it is in out-previous. Fix the error above, then run this again.`)
      }
      return fail('npm run build', e, again, 'The previous build was put back. Fix the error above, then run this again.')
    }
    try {
      fx.writeStamp(fx.commit())
    } catch (e) {
      fx.log(`Built, but no build stamp was written (the restart script will rebuild more than it needs to): ${message(e)}`)
    }
    try {
      backup.discard()
    } catch (e) {
      fx.log(`Built, but the backup in out-previous could not be removed: ${message(e)}`)
    }
  } catch (e) {
    return fail('npm run build', e, again, 'The build was not started. Fix the error above, then run this again.')
  }

  try {
    fx.log('Opening Jarvis...')
    fx.spawnApp(exe)
    await fx.sleep(REOPEN_WAIT_MS)
    if (!running().main.length) throw new Error('Jarvis is not running a few seconds after being started')
  } catch (e) {
    return fail('reopen', e, again, 'The build worked: open Jarvis from the Start menu to see what goes wrong.')
  }
  fx.log('Done: Jarvis was rebuilt and is open again.')
  return 0
}

/** Copies out/ aside, so a failed build can be undone. */
export function backupOut(repo: string): ReturnType<Effects['backup']> {
  const out = join(repo, 'out')
  const copy = join(repo, 'out-previous')
  const remove = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  remove(copy)
  const had = existsSync(out)
  if (had) cpSync(out, copy, { recursive: true })
  return {
    restore: () => {
      remove(out)
      if (had) renameSync(copy, out)
    },
    discard: () => remove(copy)
  }
}

/** Every electron.exe on the machine. Throws when the list cannot be read. */
export function listElectronProcesses(): Proc[] {
  const query = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$list = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | ForEach-Object { @{ pid = $_.ProcessId; path = $_.ExecutablePath; commandLine = $_.CommandLine; started = $_.CreationDate.ToUniversalTime().ToString('o') } })
ConvertTo-Json -InputObject $list -Compress`
  // -EncodedCommand keeps the quotes in the query from being re-read on the way in.
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(query, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30_000 })
  if (r.status !== 0 || !r.stdout.trim()) throw new Error(`could not read the process list: ${r.error?.message ?? r.stderr}`)
  const list = JSON.parse(r.stdout) as { pid: number; path: string | null; commandLine: string | null; started: string }[]
  return list.map((p) => {
    // No path means no access (a process run as administrator, say): it may be Jarvis.
    if (!p.path) throw new Error(`could not read the path of electron.exe (process ${p.pid})`)
    return { pid: p.pid, path: p.path, commandLine: p.commandLine ?? '', startedAt: Date.parse(p.started) }
  })
}

function realEffects(repo: string): Effects {
  return {
    repo,
    env: process.env,
    listProcesses: listElectronProcesses,
    readTasks: (file) => {
      try {
        return readFileSync(file, 'utf8')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw e
      }
    },
    // No /F: the app gets to shut its sessions down. Whether it worked shows in the process list.
    close: (pid) => void spawnSync('taskkill', ['/PID', String(pid)], { stdio: 'inherit' }),
    runCommand: (command) => {
      const r = spawnSync(command, { shell: true, cwd: repo, stdio: 'inherit' })
      if (r.status !== 0) throw new Error(r.error?.message ?? `${command} exited with ${r.status ?? r.signal}`)
    },
    backup: () => backupOut(repo),
    commit: () => {
      const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' })
      if (r.status !== 0 || !r.stdout.trim()) throw new Error(`git rev-parse HEAD failed: ${r.error?.message ?? r.stderr}`)
      return r.stdout.trim()
    },
    writeStamp: (commit) => void writeStamp(repo, commit),
    spawnApp: (exe) => {
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(exe, [repo], { cwd: repo, detached: true, stdio: 'ignore', env })
      child.on('error', (e) => console.log(`Could not start ${exe}: ${e.message}`))
      child.unref()
    },
    ask: async (question) => {
      if (!process.stdin.isTTY) return null
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        return await rl.question(question)
      } catch {
        return null
      } finally {
        rl.close()
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    log: (line) => console.log(line)
  }
}

if (import.meta.main) process.exitCode = await run(realEffects(join(import.meta.dirname, '..')))
