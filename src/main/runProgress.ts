// How an unattended run is going, kept in run-log.json beside the agreement (run.json, read afresh each time).
// Each milestone says one line that needs no reply, and ending the run files its one report.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRunReport, endPing, finishedSince, markOf, parkPing, projectPing, taskPing, type RunLog, type RunOutcome, type RunPark } from './away.ts'
import { na } from './debrief.ts'
import { eventsFile, logEvent } from './events.ts'
import { budgetLine, readRun, type Run, type RunProject } from './run.ts'

export const runLogFile = (dataDir: string): string => join(dataDir, 'run-log.json')

export interface RunProgressDeps {
  dataDir: string
  now: () => number
  say: (line: string) => void
  fileReport: (text: string, head: string) => void
  /** The parsed tasks file. */
  records: () => Record<string, unknown>[]
  timeZone?: () => string | undefined
}

/** `countFrom` is where the daily token count starts when an earlier run ended the same day. */
type Log = RunLog & { countFrom?: number }

const time = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v)
const entries = (v: unknown, fields: string[]): boolean =>
  Array.isArray(v) && v.every((e) => !!e && typeof e === 'object' && time((e as Record<string, unknown>).at) && fields.every((f) => typeof (e as Record<string, unknown>)[f] === 'string'))

export function createRunProgress(o: RunProgressDeps) {
  /** The saved log; null when there is none; an n/a string when it cannot be used. */
  function read(): Log | null | string {
    let content: string
    try {
      content = readFileSync(runLogFile(o.dataDir), 'utf8')
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : na('RUNLOG-UNREADABLE', 'run-log.json cannot be read.')
    }
    try {
      const l = JSON.parse(content) as Log
      const ok = l.version === 1 && time(l.startedAt) && (l.endedAt === null || time(l.endedAt)) && (l.countFrom === undefined || time(l.countFrom)) &&
        (l.told === undefined || (Array.isArray(l.told) && l.told.every((p) => typeof p === 'string'))) &&
        entries(l.done, ['project', 'task', 'outcome']) && entries(l.parks, ['project', 'action', 'reason', 'command', 'next'])
      if (ok) return l
    } catch {
      /* not JSON: said below */
    }
    return na('RUNLOG-INVALID', 'run-log.json is not a version 1 run log.')
  }

  /** Why it could not be written, or null. */
  function save(log: RunLog): string | null {
    const file = runLogFile(o.dataDir)
    const tmp = `${file}.${process.pid}.tmp`
    try {
      mkdirSync(o.dataDir, { recursive: true })
      writeFileSync(tmp, JSON.stringify(log, null, 2))
      renameSync(tmp, file)
      return null
    } catch {
      try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
      return na('RUNLOG-UNWRITABLE', 'run-log.json cannot be written.')
    }
  }

  function plan(): Run | string {
    const run = readRun(o.dataDir)
    return run ?? 'No run agreement is saved.'
  }

  /** The open run and its plan, or why there is none. */
  function open(): { run: Run; log: RunLog } | string {
    const log = read()
    if (typeof log === 'string') return log
    if (!log || log.endedAt !== null) return 'No run is open.'
    const run = plan()
    return typeof run === 'string' ? run : { run, log }
  }

  const events = eventsFile(o.dataDir)
  const runId = (log: RunLog): string => new Date(log.startedAt).toISOString()

  const find = (run: Run, name: string): RunProject | undefined => run.projects.find((p) => p.project.toLowerCase() === name.trim().toLowerCase())
  const allDone = (log: RunLog, p: RunProject): boolean => p.tasks.length > 0 && p.tasks.every((t) => markOf(log, p.project, t.id) === 'done')

  return {
    /** The open run: null when none; a string when run-log.json or run.json cannot be used. */
    openRun(): { since: number; dailyTokens?: number; weeklyPace?: boolean } | null | string {
      const log = read()
      if (typeof log === 'string') return log
      if (!log || log.endedAt !== null) return null
      const run = plan()
      return typeof run === 'string' ? run : { since: log.countFrom ?? log.startedAt, dailyTokens: run.dailyTokens, ...(run.weeklyPace === undefined ? {} : { weeklyPace: run.weeklyPace }) }
    },

    /** The open run's id, from the run log alone; null when none is known to be open. */
    openId(): string | null {
      const log = read()
      return log && typeof log !== 'string' && log.endedAt === null ? runId(log) : null
    },

    /** Whether a run is open, and usable, with the project in it. */
    includes(project: string): boolean {
      const s = open()
      return typeof s !== 'string' && !!find(s.run, project)
    },

    /**
     * Whether the project has a run task ready to start: not marked, needing nothing from the user, everything before it
     * done. False with no open run; null when the run files cannot be used. Parks name no task, so they are not left out.
     */
    runnable(project: string): boolean | null {
      const log = read()
      if (typeof log === 'string') return null
      if (!log || log.endedAt !== null) return false
      const run = plan()
      if (typeof run === 'string') return null
      const p = find(run, project)
      return !!p && p.tasks.some((t) => !markOf(log, p.project, t.id) && !t.needs && t.after.every((a) => markOf(log, p.project, a) === 'done'))
    },

    /** Null when this run task may be started now; otherwise why not. */
    startable(project: string, taskId: string): string | null {
      const s = open()
      if (typeof s === 'string') return s
      const p = find(s.run, project)
      if (!p) return `${project} is not in the run.`
      const t = p.tasks.find((x) => x.id === taskId.trim())
      if (!t) return `${p.project} has no task ${taskId} in the run.`
      const mark = markOf(s.log, p.project, t.id)
      if (mark && mark !== 'failed') return `${p.project} task ${t.id} is already marked ${mark}.`
      if (t.needs) return `${p.project} task ${t.id} needs something from the user first: ${t.needs}`
      const waiting = t.after.find((a) => markOf(s.log, p.project, a) !== 'done')
      return waiting ? `${p.project} task ${t.id} comes after ${waiting}, which is not done.` : null
    },

    /** Why this budget cannot be saved now: an open run's budget is never raised. */
    refuseRaise(dailyTokens: number | undefined): string | null {
      const old = readRun(o.dataDir)
      const saved = old && typeof old !== 'string' ? old.dailyTokens : undefined
      if (dailyTokens === undefined || saved === undefined || dailyTokens <= saved || this.openRun() === null) return null
      return `Not saved: a run is open, so its daily token budget of ${saved} cannot be raised until it ends.`
    },

    /** Why the weekly pace hold cannot be turned off now: an open run's hold is never lifted. */
    refusePaceOff(weeklyPace: boolean | undefined): string | null {
      if (weeklyPace !== false) return null
      const old = readRun(o.dataDir)
      if (old && typeof old !== 'string' && old.weeklyPace === false) return null
      return this.openRun() === null ? null : 'Not saved: a run is open, so its weekly pace hold cannot be turned off until it ends.'
    },

    start(): string {
      const run = plan()
      if (typeof run === 'string') return `Not started: ${run}`
      const old = read()
      if (typeof old === 'string') return `Not started: ${old}`
      if (old && old.endedAt === null) return 'Not started: a run is already open.'
      const now = o.now()
      // Ending a run and opening another does not start the day's count again.
      const carried = old && old.endedAt !== null && new Date(old.endedAt).toDateString() === new Date(now).toDateString() ? { countFrom: old.countFrom ?? old.startedAt } : {}
      const log: Log = { version: 1, startedAt: now, endedAt: null, done: [], parks: [], ...carried }
      const failed = save(log)
      if (failed) return `Not started: ${failed}`
      logEvent(events, {
        kind: 'run-start', run: runId(log), projects: run.projects.map((p) => p.project), tasks: run.projects.reduce((n, p) => n + p.tasks.length, 0),
        dailyTokens: run.dailyTokens ?? null, ...(run.dailyTokens === undefined ? { dailyTokensWhy: 'the user has not set one' } : {})
      })
      return `The run is open: ${run.projects.map((p) => p.project).join(', ')}. ${budgetLine(run.dailyTokens)}`
    },

    taskDone(project: string, taskId: string, outcome: RunOutcome): string {
      const s = open()
      if (typeof s === 'string') return `Not recorded: ${s}`
      const p = find(s.run, project)
      if (!p) return `Not recorded: ${project} is not in the run.`
      const t = p.tasks.find((x) => x.id === taskId.trim())
      if (!t) return `Not recorded: ${p.project} has no task ${taskId} in the run.`
      const mark = markOf(s.log, p.project, t.id)
      if (mark === 'done' || mark === outcome) return `Not recorded: ${p.project} task ${t.id} is already marked ${mark}.`
      s.log.done.push({ project: p.project, task: t.id, at: o.now(), outcome })
      // Kept in the log: work added to a finished project must not get it told again.
      const finished = allDone(s.log, p) && !s.log.told?.includes(p.project)
      if (finished) s.log.told = [...(s.log.told ?? []), p.project]
      const failed = save(s.log)
      if (failed) return `Not recorded: ${failed}`
      o.say(taskPing(p.project, t.id, t.title, outcome))
      if (finished) o.say(projectPing(p.project, p.tasks.length))
      const next = s.run.projects.every((x) => x.tasks.every((y) => markOf(s.log, x.project, y.id) === 'done')) ? ' All run tasks are done: add worthwhile work or call run_end.' : ''
      return `Recorded: ${p.project} task ${t.id} ${outcome}.${next}`
    },

    park(park: Omit<RunPark, 'at'>): string {
      const s = open()
      if (typeof s === 'string') return `Not parked: ${s}`
      const entry: RunPark = { ...park, project: find(s.run, park.project)?.project ?? park.project, at: o.now() }
      s.log.parks.push(entry)
      const failed = save(s.log)
      if (failed) return `Not parked: ${failed}`
      logEvent(events, { kind: 'parked', run: runId(s.log), project: entry.project })
      o.say(parkPing(entry))
      return `Parked: ${entry.project}.`
    },

    end(why: string): string {
      const s = open()
      if (typeof s === 'string') return `Not ended: ${s}`
      const log: RunLog = { ...s.log, endedAt: o.now(), endedWhy: why }
      // Built first: if it cannot be, the run stays open and can be ended again.
      const report = buildRunReport(s.run, log, finishedSince(o.records(), log.startedAt), o.timeZone?.())
      const failed = save(log)
      if (failed) return `Not ended: ${failed}`
      const tasks = s.run.projects.flatMap((p) => p.tasks.map((t) => markOf(log, p.project, t.id)))
      const done = tasks.filter((m) => m === 'done').length
      logEvent(events, { kind: 'run-end', run: runId(log), minutes: Math.round((log.endedAt! - log.startedAt) / 6000) / 10, done, notDone: tasks.length - done, parked: log.parks.length })
      o.say(endPing(done, tasks.length - done, log.parks.length))
      o.fileReport(report, 'Run report')
      return 'The run has ended and its report is in the inbox.'
    }
  }
}
