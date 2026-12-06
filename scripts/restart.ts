// Restarts Jarvis for the Director's `restart` tool: waits for Jarvis to quit, rebuilds if asked (keeping the previous
// build in .restart-backup), starts Jarvis and rolls back when the build fails or the new version does not come up.
// Run detached, outside Jarvis's process tree: node scripts/restart.ts <requestPath>.
// Node built-ins only: node_modules may be moved aside while this runs. Importing it does nothing.
// Files, all under <dataDir>/restart/: request.json (read), result.json (written), up.json (written by the new Jarvis).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import { lockHash, readStamp, writeStamp, type Stamp } from './buildStamp.ts'
import { electronExe, jarvisProcesses, listElectronProcesses, type Proc } from './rebuild.ts'

export type Request = { id: string; askedAt: string; repo: string; dataDir: string; rebuild: boolean; why: string; leadsOpen: string[]; previousCommit: string | null }
export type Phase = 'closing' | 'building' | 'starting' | 'done'
export type Outcome = 'restarted' | 'rebuilt' | 'not-rebuilt' | 'rolled-back' | 'not-restarted' | 'failed'
export type Result = {
  id: string
  phase: Phase
  outcome: Outcome | null
  rebuilt: boolean
  rolledBack: boolean
  commit: string | null
  previousCommit: string | null
  detail: string
  at: string
}

export type Effects = {
  /** The repo this script belongs to, from the script's own path. */
  repo: string
  now: () => number
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  /** Null when the file does not exist. */
  readFile: (path: string) => string | null
  /** Atomic: a temp file, then a rename. Makes the folder. */
  writeJson: (path: string, value: unknown) => void
  deleteFile: (path: string) => void
  exists: (path: string) => boolean
  mkdir: (path: string) => void
  rename: (from: string, to: string) => void
  /** Removes a folder and what is in it. Throws when it cannot. */
  rmDir: (path: string) => void
  /** Stdout of git in the repo. Throws when git fails. */
  git: (args: string[]) => string
  /** Runs a shell command in the repo and logs its output. Throws, with the output, when it fails. */
  runCommand: (command: string) => void
  lockHash: () => string
  readStamp: () => Stamp | null
  writeStamp: (commit: string) => void
  /** Every electron.exe on the machine. Throws when the list cannot be read. */
  listProcesses: () => Proc[]
  /** Asks the app to close; never forces it. */
  close: (pid: number) => void
  /** Ends the process and its children by force. */
  kill: (pid: number) => void
  spawnApp: (exe: string, dataDir: string) => void
}

const MAX_AGE_MS = 10 * 60_000
const QUIT_WAIT_MS = 120_000
const CLOSE_WAIT_MS = 30_000
const UP_WAIT_MS = 90_000
const MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const sameFolder = (a: string, b: string): boolean => normalize(a).replace(/[\\/]+$/, '').toLowerCase() === normalize(b).replace(/[\\/]+$/, '').toLowerCase()
const tail = (text: string, lines = 15): string => text.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-lines).join('\n')

export const backupDir = (repo: string): string => join(repo, '.restart-backup')

/** What a run has moved or made, so that only those steps are undone. */
export type Moves = { out: boolean; modules: boolean; newOut: boolean; newModules: boolean }
export const noMoves = (): Moves => ({ out: false, modules: false, newOut: false, newModules: false })

/** A rename is retried for about 5 seconds when something still holds the folder (antivirus, an indexer). */
async function renameRetry(fx: Effects, from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      fx.rename(from, to)
      return
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if ((code !== 'EBUSY' && code !== 'EPERM') || tries >= 5) throw e
      fx.log(`Could not rename ${from} (${code}); trying again.`)
      await fx.sleep(1000)
    }
  }
}

/** Moves out (and node_modules, when asked) into .restart-backup. `moves` records each step as it is done. */
export async function moveAside(fx: Effects, withModules: boolean, moves: Moves): Promise<void> {
  const backup = backupDir(fx.repo)
  fx.mkdir(backup)
  const out = join(fx.repo, 'out')
  if (fx.exists(out)) {
    await renameRetry(fx, out, join(backup, 'out'))
    moves.out = true
  }
  const modules = join(fx.repo, 'node_modules')
  if (withModules && fx.exists(modules)) {
    await renameRetry(fx, modules, join(backup, 'node_modules'))
    moves.modules = true
  }
}

/** Removes what the run made and puts back what it moved. Throws on the first step that fails. */
export async function putBack(fx: Effects, moves: Moves): Promise<void> {
  const backup = backupDir(fx.repo)
  const out = join(fx.repo, 'out')
  const modules = join(fx.repo, 'node_modules')
  if (moves.newModules) fx.rmDir(modules)
  if (moves.modules) await renameRetry(fx, join(backup, 'node_modules'), modules)
  if (moves.newOut) fx.rmDir(out)
  if (moves.out) await renameRetry(fx, join(backup, 'out'), out)
}

function parseRequest(value: unknown): Request {
  const r = value as Record<string, unknown>
  const str = (k: string): string => {
    if (typeof r?.[k] !== 'string' || !r[k]) throw new Error(`"${k}" is missing`)
    return r[k] as string
  }
  if (typeof r.rebuild !== 'boolean') throw new Error('"rebuild" is missing')
  return {
    id: str('id'),
    askedAt: str('askedAt'),
    repo: str('repo'),
    dataDir: str('dataDir'),
    rebuild: r.rebuild,
    why: typeof r.why === 'string' ? r.why : '',
    leadsOpen: Array.isArray(r.leadsOpen) ? r.leadsOpen.map(String) : [],
    previousCommit: typeof r.previousCommit === 'string' ? r.previousCommit : null
  }
}

/** Returns the exit code: 0 when a Jarvis is running at the end, 1 when not. */
export async function run(fx: Effects, requestPath: string): Promise<number> {
  let req: Request
  try {
    const text = fx.readFile(requestPath)
    if (text === null) throw new Error('the file does not exist')
    req = parseRequest(JSON.parse(text))
  } catch (e) {
    fx.log(`Not started: cannot read the request ${requestPath} (${message(e)}). Nothing was changed.`)
    return 1
  }

  const dir = join(req.dataDir, 'restart')
  const resultPath = join(dir, 'result.json')
  const upPath = join(dir, 'up.json')
  const result: Result = { id: req.id, phase: 'closing', outcome: null, rebuilt: false, rolledBack: false, commit: null, previousCommit: req.previousCommit, detail: '', at: '' }
  const save = (phase: Phase): void => {
    result.phase = phase
    try {
      result.commit = fx.readStamp()?.commit ?? null
    } catch {
      result.commit = null
    }
    result.at = new Date(fx.now()).toISOString()
    try {
      fx.writeJson(resultPath, result)
    } catch (e) {
      fx.log(`Could not write ${resultPath}: ${message(e)}`)
    }
  }
  const finish = (outcome: Outcome, detail: string, code: number): number => {
    result.outcome = outcome
    result.detail = detail
    fx.log(`${outcome}: ${detail}`)
    save('done')
    return code
  }

  const age = fx.now() - Date.parse(req.askedAt)
  if (!sameFolder(req.repo, fx.repo)) return finish('not-restarted', `The request is for ${req.repo}, not for ${fx.repo}; nothing was changed.`, 1)
  if (!(age <= MAX_AGE_MS)) return finish('not-restarted', `The request is stale (asked at ${req.askedAt}); nothing was changed.`, 1)
  fx.log(`Restart ${req.id}: rebuild ${req.rebuild}, why: ${req.why || 'n/a'}`)

  const exe = electronExe(fx.repo)
  const running = (): ReturnType<typeof jarvisProcesses> => jarvisProcesses(fx.listProcesses(), exe)
  // A failed query (a process exiting mid-query has no path) is retried, never read as closed.
  const waitGone = async (ms: number): Promise<boolean> => {
    const deadline = fx.now() + ms
    for (;;) {
      try {
        if (!running().all.length) return true
      } catch (e) {
        fx.log(`Process query failed: ${message(e)}`)
      }
      if (fx.now() >= deadline) return false
      await fx.sleep(1000)
    }
  }

  // b. Jarvis quits itself; if it does not, ask it to close.
  save('closing')
  fx.log('Waiting for Jarvis to close...')
  if (!(await waitGone(QUIT_WAIT_MS))) {
    try {
      for (const p of running().main) fx.close(p.pid)
    } catch (e) {
      fx.log(`Could not ask Jarvis to close: ${message(e)}`)
    }
    if (!(await waitGone(CLOSE_WAIT_MS))) return finish('not-restarted', 'Jarvis did not close; nothing was changed.', 1)
  }
  fx.log('Jarvis is closed.')

  // c. Rebuild.
  const backup = backupDir(fx.repo)
  let moves: Moves | null = null
  if (req.rebuild) {
    save('building')
    let install = false
    const refuse = (why: string): void => {
      result.outcome = 'not-rebuilt'
      result.detail = why
      fx.log(`Not rebuilding: ${why}`)
    }
    let refused = false
    try {
      const gitDir = resolve(fx.repo, fx.git(['rev-parse', '--git-dir']).trim())
      const marker = MARKERS.find((m) => fx.exists(join(gitDir, m)))
      if (marker) throw Object.assign(new Error(`git is in the middle of something (${marker}); finish or abort it first`), { plain: true })
      if (fx.git(['status', '--porcelain']).trim()) throw Object.assign(new Error('the folder has uncommitted or untracked changes'), { plain: true })
      const stamp = fx.readStamp()
      install = !stamp || stamp.lockHash !== fx.lockHash()
    } catch (e) {
      refused = true
      refuse((e as { plain?: boolean }).plain ? message(e) : `could not check the folder: ${message(e)}`)
    }
    if (!refused && fx.exists(backup)) {
      try {
        fx.rmDir(backup)
      } catch (e) {
        refused = true
        refuse(`the old backup ${backup} could not be deleted (${message(e)})`)
      }
    }
    if (!refused) {
      const m = noMoves()
      try {
        fx.log(`Moving the current build aside${install ? ' with node_modules (package-lock.json changed)' : ''}...`)
        await moveAside(fx, install, m)
        if (install) {
          m.newModules = true
          fx.log('Running npm ci...')
          fx.runCommand('npm ci')
        }
        m.newOut = true
        fx.log('Running npm run build...')
        fx.runCommand('npm run build')
        const commit = fx.git(['rev-parse', 'HEAD']).trim()
        fx.writeStamp(commit)
        moves = m
        result.rebuilt = true
        fx.log(`Built commit ${commit}.`)
      } catch (e) {
        const why = tail(message(e))
        fx.log(`The build failed: ${why}`)
        try {
          await putBack(fx, m)
          result.outcome = 'rolled-back'
          result.rolledBack = true
          result.detail = `The build failed and the previous build was put back:\n${why}`
        } catch (r) {
          result.outcome = 'failed'
          result.detail = `The build failed (${why}) and the previous build could not be put back (${message(r)}); it is in ${backup}.`
          fx.log(result.detail)
        }
      }
    }
  }

  // d. Start.
  save('starting')
  const waitUp = async (): Promise<boolean> => {
    const deadline = fx.now() + UP_WAIT_MS
    for (;;) {
      try {
        const text = fx.readFile(upPath)
        if (text !== null && (JSON.parse(text) as { id?: unknown }).id === req.id) return true
      } catch {
        // Half-written or not JSON yet: look again.
      }
      if (fx.now() >= deadline) return false
      await fx.sleep(1000)
    }
  }
  const start = async (): Promise<boolean> => {
    try {
      fx.deleteFile(upPath)
    } catch (e) {
      fx.log(`Could not delete ${upPath}: ${message(e)}`)
    }
    fx.log('Starting Jarvis...')
    try {
      fx.spawnApp(exe, req.dataDir)
    } catch (e) {
      fx.log(`Could not start ${exe}: ${message(e)}`)
      return false
    }
    return waitUp()
  }
  const how = `Open Jarvis from the Start menu. The log of this restart is next to the files in ${dir}.`

  if (!fx.exists(exe)) return finish('failed', `Jarvis was not started: ${exe} does not exist. Run npm ci in ${fx.repo}, then open Jarvis from the Start menu.`, 1)
  if (await start()) {
    const outcome = result.outcome ?? (result.rebuilt ? 'rebuilt' : 'restarted')
    return finish(outcome, result.detail || (outcome === 'rebuilt' ? 'The new build is running.' : 'Jarvis is running.'), outcome === 'failed' ? 1 : 0)
  }
  if (!moves) return finish('failed', `Jarvis did not come up within ${UP_WAIT_MS / 1000} seconds. ${how}`, 1)

  // The new version did not come up: close it, put the old build back, start that.
  fx.log('The new version did not come up; rolling back.')
  try {
    for (const p of running().main) fx.close(p.pid)
  } catch (e) {
    fx.log(`Could not ask the new version to close: ${message(e)}`)
  }
  if (!(await waitGone(CLOSE_WAIT_MS))) {
    fx.log('It did not close; ending it by force.')
    try {
      for (const p of running().all) fx.kill(p.pid)
    } catch (e) {
      fx.log(`Could not end it: ${message(e)}`)
    }
    // The single-instance lock would otherwise end the old version as soon as it started.
    if (!(await waitGone(CLOSE_WAIT_MS))) return finish('failed', `The new version did not come up and would not close, so the previous build was not put back (it is in ${backup}). End electron.exe in Task Manager, then ${how}`, 1)
  }
  try {
    await putBack(fx, moves)
  } catch (e) {
    return finish('failed', `The new version did not come up and the previous build could not be put back (${message(e)}); it is in ${backup}. ${how}`, 1)
  }
  result.rolledBack = true
  try {
    fx.rmDir(backup)
  } catch {
    // An empty leftover folder; the next rebuild deletes it.
  }
  if (await start()) return finish('rolled-back', 'the new version did not come up; the previous build is running', 0)
  return finish('failed', `The new version did not come up, the previous build was put back, and it did not come up either. ${how}`, 1)
}

function realEffects(repo: string): Effects {
  return {
    repo,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw e
      }
    },
    writeJson: (path, value) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2))
      renameSync(`${path}.tmp`, path)
    },
    deleteFile: (path) => {
      try {
        unlinkSync(path)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    },
    exists: existsSync,
    mkdir: (path) => void mkdirSync(path, { recursive: true }),
    rename: renameSync,
    rmDir: (path) => rmSync(path, { recursive: true, force: true, maxRetries: 3 }),
    git: (args) => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.error?.message ?? r.stderr}`)
      return r.stdout
    },
    runCommand: (command) => {
      const r = spawnSync(command, { shell: true, cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
      const output = `${r.stdout ?? ''}${r.stderr ?? ''}`
      console.log(output)
      if (r.status !== 0) throw new Error(`${command} exited with ${r.status ?? r.signal ?? r.error?.message}\n${output}`)
    },
    lockHash: () => lockHash(repo),
    readStamp: () => readStamp(repo),
    writeStamp: (commit) => void writeStamp(repo, commit),
    listProcesses: listElectronProcesses,
    close: (pid) => void spawnSync('taskkill', ['/PID', String(pid)], { stdio: 'inherit' }),
    kill: (pid) => void spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'inherit' }),
    spawnApp: (exe, dataDir) => {
      const env: Record<string, string | undefined> = { ...process.env, JARVIS_USER_DATA: dataDir }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(exe, [repo], { cwd: repo, detached: true, stdio: 'ignore', env })
      child.on('error', (e) => console.log(`Could not start ${exe}: ${e.message}`))
      child.unref()
    }
  }
}

if (import.meta.main) {
  const requestPath = process.argv[2]
  if (!requestPath) {
    console.log('Usage: node scripts/restart.ts <requestPath>')
    process.exitCode = 1
  } else process.exitCode = await run(realEffects(join(import.meta.dirname, '..')), requestPath)
}

export { realEffects }
