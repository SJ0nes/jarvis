// The run agreement, settled with the user before an unattended run, kept in run.json. Each save replaces
// the whole file, and a file that does not pass the checks is n/a, never half a run.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { na } from './debrief.ts'
import type { Na } from './scorecard.ts'
import type { WeekPace } from './weekPace.ts'
import { ADDED_FIELDS, refusedAdded } from './worthwhile.ts'

export interface RunTask {
  id: string
  title: string
  minutes: number
  tokens: number
  /** Ids of tasks in the same project that must finish first. */
  after: string[]
  approvedBy: 'user' | 'director'
  /** A press or decision only the user can make before this task can start. */
  needs?: string
  /** The next five are only on a task the Director added; see worthwhile.ts. */
  reason?: string
  benefit?: string
  finishTest?: string
  /** Words from the goal or a worthwhile example naming who or what benefits. */
  serves?: string
  kind?: string
}

export interface RunProject {
  project: string
  goal: string
  limits: string[]
  /** Examples of extra work that would be worthwhile. */
  worthwhile: string[]
  /** Settled up front. */
  decisions: { question: string; answer: string }[]
  /** 1 goes first when the plan limit is tight. */
  priority: number
  /** The agreed work, as a graph; may be empty. */
  tasks: RunTask[]
}
export interface Run {
  version: 1
  savedAt: string
  /** By priority. */
  projects: RunProject[]
  /** The user's own daily token budget; never defaulted. */
  dailyTokens?: number
  /** The user's own choice; left out, the weekly pace hold applies. */
  weeklyPace?: boolean
}

export const runFile = (dataDir: string): string => join(dataDir, 'run.json')

const filled = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const object = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})

/** Larger figures are a slip, not an estimate. */
const MAX_MINUTES = 10_000
const MAX_TOKENS = 1_000_000_000

const budgetOk = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= MAX_TOKENS
const BUDGET_WHY = `dailyTokens must be a whole number above 0, at most ${MAX_TOKENS}.`

/** The one line that says what the daily budget is. */
export const budgetLine = (dailyTokens: number | undefined): string =>
  dailyTokens === undefined
    ? `Daily token budget: ${na('RUN-NO-BUDGET', 'the user has not set one')}; no daily limit is applied.`
    : `Daily token budget: ${dailyTokens}.`

/** The one line that says whether the weekly pace hold applies, and with a reading, where the week stands against it. */
export const paceLine = (weeklyPace: boolean | undefined, pace?: WeekPace): string => {
  if (weeklyPace === false) return 'Weekly pace hold: off (the user turned it off).'
  if (!pace) return 'Weekly pace hold: on.'
  return 'na' in pace ? `Weekly pace hold: on, but ${pace.na}` : `Weekly pace hold: on. ${pace.line}`
}

/** A project's tasks, trimmed, or why they cannot make a graph. */
function checkTasks(input: unknown): { tasks: RunTask[] } | { why: string } {
  if (!Array.isArray(input)) return { why: 'tasks must be a list.' }
  const tasks: RunTask[] = []
  const byId = new Map<string, RunTask>()
  for (const [n, raw] of input.entries()) {
    const t = object(raw)
    if (!filled(t.id) || !filled(t.title)) return { why: `task number ${n + 1} needs an id and a title.` }
    const id = t.id.trim()
    const wrong = (why: string): { why: string } => ({ why: `task ${id}: ${why}` })
    if (byId.has(id)) return wrong('the id is used twice.')
    const { minutes, tokens, after, approvedBy, needs } = t
    if (typeof minutes !== 'number' || !(minutes > 0 && minutes <= MAX_MINUTES)) return wrong(`minutes must be a number above 0, at most ${MAX_MINUTES}.`)
    if (typeof tokens !== 'number' || !(tokens > 0 && tokens <= MAX_TOKENS)) return wrong(`tokens must be a number above 0, at most ${MAX_TOKENS}.`)
    if (!Array.isArray(after) || !after.every(filled)) return wrong('after must be a list of task ids.')
    if (approvedBy !== 'user' && approvedBy !== 'director') return wrong('approvedBy must be user or director.')
    if (needs !== undefined && !filled(needs)) return wrong('needs is blank; leave it out if there is none.')
    const task: RunTask = { id, title: t.title.trim(), minutes, tokens, after: after.map((a) => a.trim()), approvedBy, ...(filled(needs) ? { needs: needs.trim() } : {}) }
    if (approvedBy === 'director') {
      for (const field of ADDED_FIELDS) {
        const value = t[field]
        if (filled(value)) task[field] = value.trim()
      }
    }
    byId.set(id, task)
    tasks.push(task)
  }
  for (const t of tasks) {
    for (const a of t.after) {
      if (a === t.id) return { why: `task ${t.id}: it cannot come after itself.` }
      if (!byId.has(a)) return { why: `task ${t.id}: after names ${a}, which is not a task in this project.` }
    }
  }
  const clear = new Set<string>()
  const open = new Set<string>()
  const loops = (t: RunTask): boolean => {
    if (clear.has(t.id)) return false
    if (open.has(t.id)) return true
    open.add(t.id)
    if (t.after.some((a) => loops(byId.get(a)!))) return true
    clear.add(t.id)
    return false
  }
  const looped = tasks.find(loops)
  return looped ? { why: `task ${looped.id}: its after list leads back round in a cycle.` } : { tasks }
}

/** The projects, trimmed and sorted by priority, or why they cannot make a run. */
function check(input: unknown): { projects: RunProject[] } | { refused: string } {
  if (!Array.isArray(input) || !input.length) return { refused: 'the run needs at least one project.' }
  const projects: RunProject[] = []
  const names = new Set<string>()
  const priorities = new Map<number, string>()
  for (const [n, raw] of input.entries()) {
    const f = object(raw)
    if (!filled(f.project)) return { refused: `project number ${n + 1}: the project name is empty.` }
    const project = f.project.trim()
    const wrong = (why: string): { refused: string } => ({ refused: `${project}: ${why}` })
    if (names.has(project.toLowerCase())) return wrong('the project is listed twice.')
    names.add(project.toLowerCase())
    if (!filled(f.goal)) return wrong('the goal is empty.')
    const { priority } = f
    if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1) return wrong('the priority must be a whole number, 1 or more.')
    const other = priorities.get(priority)
    if (other !== undefined) return wrong(`the priority ${priority} is already ${other}'s.`)
    priorities.set(priority, project)
    for (const field of ['limits', 'worthwhile'] as const) {
      const list = f[field]
      if (!Array.isArray(list) || !list.every(filled)) return wrong(`${field} must be a list with no blank entries.`)
    }
    const { decisions } = f
    if (!Array.isArray(decisions) || !decisions.every((d) => filled(object(d).question) && filled(object(d).answer))) return wrong('decisions must be a list, each with a question and an answer.')
    const graph = checkTasks(f.tasks)
    if ('why' in graph) return wrong(graph.why)
    const unworthy = refusedAdded(f.goal, f.worthwhile as string[], graph.tasks)
    if (unworthy) return wrong(unworthy)
    projects.push({
      project,
      goal: f.goal.trim(),
      limits: (f.limits as string[]).map((s) => s.trim()),
      worthwhile: (f.worthwhile as string[]).map((s) => s.trim()),
      decisions: (decisions as RunProject['decisions']).map((d) => ({ question: d.question.trim(), answer: d.answer.trim() })),
      priority,
      tasks: graph.tasks
    })
  }
  return { projects: projects.sort((a, b) => a.priority - b.priority) }
}

/** The saved agreement; null when there is none; an n/a string when it cannot be used. */
export function readRun(dataDir: string): Run | null | Na {
  let content: string
  try {
    content = readFileSync(runFile(dataDir), 'utf8')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : na('RUN-UNREADABLE', 'run.json cannot be read.')
  }
  const invalid = (why: string): Na => na('RUN-INVALID', `run.json ${why}`)
  let file: Record<string, unknown>
  try {
    file = object(JSON.parse(content))
  } catch {
    return invalid('is not valid JSON.')
  }
  if (file.version !== 1) return invalid('is not a version 1 run.')
  if (!filled(file.savedAt) || Number.isNaN(Date.parse(file.savedAt))) return invalid('has no valid savedAt time.')
  // A run saved before projects had tasks has none.
  const saved = Array.isArray(file.projects) ? file.projects.map((p) => ({ ...object(p), tasks: object(p).tasks === undefined ? [] : object(p).tasks })) : file.projects
  const checked = check(saved)
  if ('refused' in checked) return invalid(`is wrong: ${checked.refused}`)
  const { dailyTokens } = file
  if (dailyTokens !== undefined && !budgetOk(dailyTokens)) return invalid(`is wrong: ${BUDGET_WHY}`)
  const { weeklyPace } = file
  if (weeklyPace !== undefined && typeof weeklyPace !== 'boolean') return invalid('is wrong: weeklyPace must be true or false.')
  return { version: 1, savedAt: file.savedAt, projects: checked.projects, ...(dailyTokens === undefined ? {} : { dailyTokens }), ...(weeklyPace === undefined ? {} : { weeklyPace }) }
}

/** Replaces the whole agreement; a refused or failed save leaves the old file as it was. */
export function saveRun(dataDir: string, projects: RunProject[], dailyTokens?: number, weeklyPace?: boolean): Run | { refused: string } {
  const checked = check(projects)
  if ('refused' in checked) return checked
  if (dailyTokens !== undefined && !budgetOk(dailyTokens)) return { refused: BUDGET_WHY }
  if (weeklyPace !== undefined && typeof weeklyPace !== 'boolean') return { refused: 'weeklyPace must be true or false.' }
  // Left out, the saved figure and choice stay.
  const old = readRun(dataDir)
  const budget = dailyTokens ?? (old && typeof old !== 'string' ? old.dailyTokens : undefined)
  const pace = weeklyPace ?? (old && typeof old !== 'string' ? old.weeklyPace : undefined)
  const run: Run = { version: 1, savedAt: new Date().toISOString(), projects: checked.projects, ...(budget === undefined ? {} : { dailyTokens: budget }), ...(pace === undefined ? {} : { weeklyPace: pace }) }
  const tmp = `${runFile(dataDir)}.${process.pid}.tmp`
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(tmp, JSON.stringify(run, null, 2))
    renameSync(tmp, runFile(dataDir))
  } catch {
    try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
    return { refused: na('RUN-UNWRITABLE', 'run.json cannot be written.') }
  }
  return run
}
