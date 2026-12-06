// The Director's restart tool, Jarvis side: what stops a restart, the request files, the detached launch and the
// report afterwards. The script that does the restart (scripts/restart.ts) shares only the files under
// <dataDir>/restart/. Every effect is passed in, so none of this needs a real git, pipe, explorer or Electron.
import { execFile, execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { delimiter, join, resolve } from 'node:path'

export interface LeadSnap {
  name: string
  midTurn: boolean
  helpers: number
  unsent: boolean
  openTask: boolean
}
export interface Snapshot {
  leads: LeadSnap[]
  /** Queued starts not held and due within 10 minutes. */
  queuedDue: { id: string; project: string; startAt: number }[]
  /** null: none; a string: the run state could not be read; an object: an unattended run is open. */
  openRun: null | string | object
  /** What is going through right now, e.g. "a merge of lead X". */
  inFlight: string[]
  /** How many of the test queue's slots are held; null when that could not be read. */
  heavyRuns: number | null
  mainGit: { midMerge: string | null; dirty: string[] } | { error: string }
}
export interface Stamp {
  commit: string
  lockHash: string
  builtAt: string
}
export interface Plan {
  rebuild: boolean
  why: string
  leadsOpen: string[]
  previousCommit: string | null
}
export interface Head {
  commit: string | null
  lockHash: string | null
  stamp: Stamp | null
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

export function restartBlockers(s: Snapshot): string[] {
  const out: string[] = []
  for (const l of s.leads) {
    if (l.midTurn) out.push(`lead ${l.name} is in the middle of a turn`)
    if (l.helpers > 0) out.push(`lead ${l.name} has ${plural(l.helpers, 'helper or background job', 'helpers or background jobs')} running`)
    if (l.unsent) out.push(`lead ${l.name} has a goal typed that is not confirmed sent yet`)
  }
  for (const q of s.queuedDue) out.push(`a queued start for ${q.project} is due within 10 minutes`)
  if (typeof s.openRun === 'string') out.push('could not read the unattended run state')
  else if (s.openRun) out.push('an unattended run is open')
  for (const f of s.inFlight) out.push(`${f} is in flight`)
  if (s.heavyRuns === null) out.push('could not tell whether a build or check is running')
  else if (s.heavyRuns > 0) out.push(`${plural(s.heavyRuns, 'build or check is', 'builds or checks are')} running`)
  if ('error' in s.mainGit) out.push(`could not read the main checkout's git state (${s.mainGit.error})`)
  else if (s.mainGit.midMerge) out.push(`the main checkout is in the middle of a ${s.mainGit.midMerge}`)
  return out
}

/** Leads with an open task that are not mid-turn: a restart closes them. */
export const idleLeads = (s: Snapshot): string[] => s.leads.filter((l) => l.openTask && !l.midTurn).map((l) => l.name)

export const needsRebuild = (stamp: Stamp | null, head: { commit: string | null; lockHash: string | null }): boolean =>
  !stamp || stamp.commit !== head.commit || stamp.lockHash !== head.lockHash

/** The checkout's commit, its package-lock hash and the stamp the last build left in out/build-stamp.json; each null when it cannot be read. */
export function readHead(repo: string, gitHead: (cwd: string) => string = (cwd) => execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], { cwd, timeout: 10_000, windowsHide: true, encoding: 'utf8' })): Head {
  let commit: string | null = null
  try {
    commit = gitHead(repo).trim() || null
  } catch {
    /* stays null */
  }
  let lockHash: string | null = null
  try {
    lockHash = createHash('sha256').update(readFileSync(join(repo, 'package-lock.json'))).digest('hex')
  } catch {
    /* stays null */
  }
  let stamp: Stamp | null = null
  const s = readJson<Partial<Stamp>>(join(repo, 'out', 'build-stamp.json'))
  if (s && typeof s.commit === 'string' && typeof s.lockHash === 'string' && typeof s.builtAt === 'string') stamp = { commit: s.commit, lockHash: s.lockHash, builtAt: s.builtAt }
  return { commit, lockHash, stamp }
}

// ---------- reading the main checkout ----------

export type Exec = (cwd: string, args: string[]) => Promise<{ ok: boolean; out: string; err: string }>

export const gitExec: Exec = (cwd, args) =>
  new Promise((done) => {
    execFile('git', ['--no-optional-locks', ...args], { cwd, timeout: 10_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
      done({ ok: !e, out: String(out), err: String(err) || (e ? e.message : '') })
    })
  })

const MARKERS: [string, string][] = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase']
]

export async function mainGit(repo: string, exec: Exec): Promise<{ midMerge: string | null; dirty: string[] } | { error: string }> {
  try {
    const dir = await exec(repo, ['rev-parse', '--git-dir'])
    if (!dir.ok) return { error: dir.err.trim().split('\n')[0] || 'git failed' }
    const gitDir = resolve(repo, dir.out.trim())
    const midMerge = MARKERS.find(([file]) => existsSync(join(gitDir, file)))?.[1] ?? null
    const st = await exec(repo, ['status', '--porcelain'])
    if (!st.ok) return { error: st.err.trim().split('\n')[0] || 'git failed' }
    const dirty = st.out.split(/\r?\n/).filter((l) => l.length > 3).map((l) => l.slice(3))
    return { midMerge, dirty }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

// ---------- the test queue's slots ----------

/** The pipe name of slot k, as hooks/slot.mjs makes it. */
export const heavyPipe = (k: number): string => (process.env.JARVIS_SLOT_PIPE || '\\\\.\\pipe\\jarvis-heavy-') + k

/** true: something holds the pipe; false: no pipe; null: cannot tell. Connecting is harmless: slot.mjs's server drops every connection. */
export const pipeProbe = (path: string): Promise<boolean | null> =>
  new Promise((done) => {
    const sock = connect(path)
    const end = (v: boolean | null): void => {
      clearTimeout(timer)
      sock.destroy()
      done(v)
    }
    const timer = setTimeout(() => end(null), 2000)
    sock.once('connect', () => end(true))
    sock.once('error', (e: NodeJS.ErrnoException) => end(e.code === 'ENOENT' ? false : e.code === 'EBUSY' ? true : null))
  })

export async function heavyInUse(n: number, probe: (pipe: string) => Promise<boolean | null> = pipeProbe): Promise<number | null> {
  try {
    let held = 0
    for (let k = 1; k <= n; k++) {
      const r = await probe(heavyPipe(k))
      if (r === null) return null
      if (r) held++
    }
    return held
  } catch {
    return null
  }
}

/** Absolute node.exe from PATH, or null. */
export function findNode(env: Record<string, string | undefined>): string | null {
  const get = (name: string): string | undefined => env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name]
  const exts = (get('PATHEXT') || '.EXE').split(';').filter(Boolean)
  for (const dir of (get('PATH') ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const file = join(dir, 'node' + ext.toLowerCase())
      if (/\.exe$/i.test(file) && existsSync(file)) return resolve(file)
    }
  }
  return null
}

// ---------- the restarter ----------

export interface RestartDeps {
  snapshot(): Promise<Snapshot>
  head(): Head
  fire(plan: Plan): Promise<string>
  tell(text: string): void
  now(): number
  /** What the restart script has written for the request now in flight (see readOutcome), or null when nothing. */
  result(): { phase: string; outcome: string | null } | null
}
export interface AskArgs {
  rebuild: 'auto' | 'yes' | 'no'
  when: 'now' | 'when_idle' | 'cancel'
  why: string
}
interface Pending {
  rebuild: 'auto' | 'yes' | 'no'
  why: string
  since: number
  lastReminder: number | null
}

const HOUR = 3_600_000
/** A restart that has not taken this Jarvis down by now did not start, or the script gave up. */
const STILL_HERE_MS = 4 * 60_000

export function createRestarter(deps: RestartDeps) {
  let latched = false
  let launchedAt = 0
  let pending: Pending | null = null

  const wantsRebuild = (mode: AskArgs['rebuild']): boolean => mode === 'yes' || (mode === 'auto' && needsRebuild(deps.head().stamp, deps.head()))

  /** Why a restart with this much rebuild cannot go ahead, or null. */
  function refusal(mode: AskArgs['rebuild'], s: Snapshot): string | null {
    if (!wantsRebuild(mode)) return null
    if (deps.head().commit === null) return "A rebuild is wanted but I cannot read the repository's git state, so nothing was restarted. Ask with rebuild 'no' to restart without one."
    if ('error' in s.mainGit) return null
    const bits = [s.mainGit.midMerge ? `the main checkout is in the middle of a ${s.mainGit.midMerge}` : null, s.mainGit.dirty.length ? `the main checkout has uncommitted changes (${s.mainGit.dirty.slice(0, 5).join(', ')}${s.mainGit.dirty.length > 5 ? `, and ${s.mainGit.dirty.length - 5} more` : ''})` : null].filter(Boolean)
    return bits.length ? `A rebuild is wanted but ${bits.join(' and ')}, so nothing was restarted. Commit or set those aside, or ask with rebuild 'no' to restart without a rebuild.` : null
  }

  async function go(mode: AskArgs['rebuild'], why: string, s: Snapshot): Promise<string> {
    if (latched) return 'Already restarting.'
    latched = true
    launchedAt = deps.now()
    pending = null
    try {
      const text = await deps.fire({ rebuild: wantsRebuild(mode), why, leadsOpen: idleLeads(s), previousCommit: deps.head().commit })
      const idle = idleLeads(s)
      return idle.length ? `${text} Open leads that will be closed: ${idle.join(', ')}.` : text
    } catch (e) {
      latched = false
      return `The restart could not be started: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  const blocked = (b: string[]): string => `Nothing was restarted: ${b.join('; ')}.`

  return {
    restarting: (): boolean => latched,
    pending: (): object | null => (pending ? { rebuild: pending.rebuild, why: pending.why, since: pending.since } : null),

    async ask(a: AskArgs): Promise<string> {
      if (a.when === 'cancel') {
        const had = pending !== null
        pending = null
        return had ? 'Cancelled: no restart is waiting any more.' : 'No restart was waiting.'
      }
      if (latched) return 'Already restarting.'
      let s = await deps.snapshot()
      let b = restartBlockers(s)
      if (!b.length) {
        const no = refusal(a.rebuild, s)
        if (no) return no
        // One more look right before going: the first may be a few seconds old.
        s = await deps.snapshot()
        b = restartBlockers(s)
        if (!b.length) return go(a.rebuild, a.why, s)
      }
      if (a.when === 'when_idle') {
        pending = { rebuild: a.rebuild, why: a.why, since: deps.now(), lastReminder: null }
        return `${blocked(b)} I will restart by itself once they finish.`
      }
      return `${blocked(b)} Say "restart when they finish" (when_idle) and I will restart by myself once they have.`
    },

    async tick(): Promise<void> {
      if (latched) {
        if (deps.now() - launchedAt > STILL_HERE_MS) {
          const r = deps.result()
          if (!r || r.outcome === 'not-restarted' || r.outcome === 'failed') {
            latched = false
            deps.tell(`The restart did not happen: Jarvis is still running${r ? ` (the script ended with ${r.outcome})` : ' and the script never reported'}. Restarts are allowed again.`)
          }
        }
        return
      }
      if (!pending) return
      const p = pending
      const s = await deps.snapshot()
      if (!pending || latched) return
      const b = restartBlockers(s)
      if (b.length) {
        const now = deps.now()
        if (now - p.since >= HOUR && (p.lastReminder === null || now - p.lastReminder >= HOUR)) {
          p.lastReminder = now
          deps.tell(`Still waiting to restart, held up by: ${b.join('; ')}.`)
        }
        return
      }
      const no = refusal(p.rebuild, s)
      if (no) {
        pending = null
        deps.tell(`The restart you asked to happen when things were idle was dropped. ${no}`)
        return
      }
      deps.tell('Restarting now as asked.')
      await go(p.rebuild, p.why, s)
    }
  }
}

// ---------- the request and the launch ----------

const restartDir = (dataDir: string): string => join(dataDir, 'restart')

function writeJson(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2))
  renameSync(tmp, file)
}
function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export interface LaunchOptions {
  dataDir: string
  repo: string
  nodePath: string | null
  plan: Plan
  now: number
  spawn?: (cmd: string, args: string[], opts: { detached: true; stdio: 'ignore'; windowsHide?: boolean }) => { unref(): void }
  quit: () => void
  quitDelayMs?: number
  /** How long to wait for the script's first sign (default 20 s), how often to look, and the wait itself; set in tests. */
  startWaitMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
}

const pct = (p: string): string => p.replace(/%/g, '%%')

/** What the script has written for the request now in flight: null when there is no request, no result or the result is for another one. */
export function readOutcome(dir: string): { phase: string; outcome: string | null } | null {
  const req = readJson<{ id: string }>(join(dir, 'request.json'))
  const res = readJson<Result>(join(dir, 'result.json'))
  return req && res && res.id === req.id ? { phase: res.phase, outcome: res.outcome } : null
}

/** Starts the detached script and quits once it has shown it is running. Throws, quitting nothing, when it cannot. */
export async function launchRestart(o: LaunchOptions): Promise<string> {
  if (!o.nodePath) throw new Error('I could not find node.exe on this PC, so nothing was restarted.')
  const dir = restartDir(o.dataDir)
  mkdirSync(dir, { recursive: true })
  const requestPath = join(dir, 'request.json')
  // Earlier answers belong to an earlier request.
  for (const f of ['result.json', 'up.json']) rmSync(join(dir, f), { force: true })
  writeJson(requestPath, {
    id: `r-${o.now}`,
    askedAt: new Date(o.now).toISOString(),
    repo: o.repo,
    dataDir: o.dataDir,
    rebuild: o.plan.rebuild,
    why: o.plan.why,
    leadsOpen: o.plan.leadsOpen,
    previousCommit: o.plan.previousCommit
  })
  const runCmd = join(dir, 'run.cmd')
  const line = `"${pct(o.nodePath)}" "${pct(join(o.repo, 'scripts', 'restart.ts'))}" "${pct(requestPath)}" >> "${pct(join(dir, 'log.txt'))}" 2>&1`
  // cmd reads the file in the OEM code page; the paths are written as UTF-8.
  writeFileSync(runCmd, `chcp 65001>nul\r\n@echo off\r\n${line}\r\n`)
  const run = o.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts))
  run('explorer.exe', [runCmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  // The script writes phase "closing" first; until it has, quitting could leave Jarvis gone and nothing coming back.
  const sleep = o.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)))
  const poll = o.pollMs ?? 250
  const looks = Math.ceil((o.startWaitMs ?? 20_000) / poll)
  let started = false
  for (let i = 0; i <= looks && !started; i++) {
    const seen = readOutcome(dir)
    if (seen?.phase === 'done') {
      // An early refusal (repo mismatch, stale request) ends before "closing": nothing would bring Jarvis back.
      const detail = readJson<Result>(join(dir, 'result.json'))?.detail
      rmSync(requestPath, { force: true })
      throw new Error(`the restart script refused before closing Jarvis (${detail || 'no detail given'}); Jarvis keeps running`)
    }
    if (seen) started = true
    else if (i < looks) await sleep(poll)
  }
  if (!started) {
    // So the next ask is not told about a restart that never began.
    rmSync(requestPath, { force: true })
    throw new Error(`the restart script did not start; Jarvis keeps running; see ${join(dir, 'log.txt')}`)
  }
  setTimeout(o.quit, o.quitDelayMs ?? 5000)
  const minutes = o.plan.rebuild ? 5 : 1
  return `Restarting now (rebuild: ${o.plan.rebuild ? 'yes' : 'no'}). Back in about ${plural(minutes, 'minute', 'minutes')}; I'll say what happened.`
}

interface Request {
  id: string
  askedAt: string
  leadsOpen?: string[]
}
interface Result {
  id: string
  phase: string
  outcome: string | null
  rebuilt: boolean
  rolledBack: boolean
  commit: string | null
  previousCommit: string | null
  detail: string
  at: string
  reportedAt?: string
}

/** Records that the new Jarvis is up, once, for the request the script has got to "starting" on. */
export function markUp(dir: string, pid: number, commit: string | null, now: number): boolean {
  const req = readJson<Request>(join(dir, 'request.json'))
  const res = readJson<Result>(join(dir, 'result.json'))
  if (!req || !res || res.phase !== 'starting' || res.id !== req.id) return false
  const upFile = join(dir, 'up.json')
  const up = readJson<{ id: string }>(upFile)
  if (up && up.id === req.id) return false
  writeJson(upFile, { id: req.id, pid, commit, at: new Date(now).toISOString() })
  return true
}

const NEVER_REPORTED_MS = 15 * 60_000
const short = (c: string | null): string => (c ? c.slice(0, 7) : 'n/a (built before build stamps)')

export function restartReport(dir: string, now: number): string | null {
  const req = readJson<Request>(join(dir, 'request.json'))
  const res = readJson<Result>(join(dir, 'result.json'))
  const log = join(dir, 'log.txt')
  if (res && res.reportedAt) return null
  if (res && res.phase === 'done') {
    const bad = res.rolledBack || (res.outcome !== 'restarted' && res.outcome !== 'rebuilt')
    const restarted = res.outcome === 'restarted' || res.outcome === 'rebuilt' || res.outcome === 'not-rebuilt' || res.outcome === 'rolled-back'
    const failed = res.outcome === 'failed'
    const parts = [
      failed
        ? `Restart finished (failed): the restart failed: ${res.detail || 'no detail given'}. ${res.rebuilt ? 'Rebuilt' : 'Not rebuilt'}.`
        : `Restart finished (${res.outcome ?? 'unknown'}): Jarvis ${restarted ? 'was restarted' : 'was not restarted'}, ${res.rebuilt ? 'rebuilt' : 'not rebuilt'}.`,
      `Version now: ${short(res.commit)}${res.previousCommit ? ` (before: ${short(res.previousCommit)})` : ''}.`
    ]
    if (res.rolledBack) parts.push('The new build failed and the previous version was put back.')
    if (res.detail && !failed) parts.push(`Detail: ${res.detail}`)
    parts.push(req?.leadsOpen?.length ? `Leads that were open before the restart (closed by it): ${req.leadsOpen.join(', ')}.` : 'No leads were open before the restart.')
    if (bad) parts.push(`Log: ${log}`)
    return parts.join(' ')
  }
  if (req && Number.isFinite(Date.parse(req.askedAt)) && now - Date.parse(req.askedAt) > NEVER_REPORTED_MS) {
    return `A restart asked for at ${req.askedAt} never reported back (last phase: ${res?.phase ?? 'none'}). Check the log: ${log}`
  }
  return null
}

/** The restart note for the Director, once: null while the script is still going (nothing is used up then), and null after it has been given. */
export function takeRestartNote(dir: string, now: number): string | null {
  const text = restartReport(dir, now)
  if (!text) return null
  markReported(dir, now)
  return `[Jarvis restart note, from Jarvis itself] ${text}`
}

/** Marks the current result as told. With no result at all (a restart that never reported), a stub carries the mark. */
export function markReported(dir: string, now: number): void {
  const file = join(dir, 'result.json')
  const res = readJson<Result>(file)
  const at = new Date(now).toISOString()
  if (res) {
    writeJson(file, { ...res, reportedAt: at })
    return
  }
  const req = readJson<Request>(join(dir, 'request.json'))
  if (!req) return
  writeJson(file, { id: req.id, phase: 'closing', outcome: null, rebuilt: false, rolledBack: false, commit: null, previousCommit: null, detail: 'never reported back', at, reportedAt: at })
}
