// How long the agreed work of a run is likely to keep Jarvis busy, and what is likely to stop it first.
// Pure maths: the time, the run, the learned spread and the usage readings are all passed in.
import type { Spread } from './calibration.ts'
import { na } from './debrief.ts'
import { STALE_MS } from './fit.ts'
import type { RunProject, RunTask } from './run.ts'
import type { Na } from './scorecard.ts'

export interface Usage {
  fivePct: number | null
  fiveResets: number | null
  weekPct: number | null
  weekResets: number | null
  readingAt: number | null
  /** Jarvis tokens per 1% of each window; null until learned. */
  perPct: number | null
  perPctWeek: number | null
  /** The soft reserve lines, in percent. */
  ceilingFive: number
  ceilingWeek: number
}

export interface ForecastInput {
  now: number
  projects: RunProject[]
  /** Spread of actual / estimate for minutes; null while not learned. */
  minutes: Spread | null
  /** Median actual / estimate for tokens; null while not learned (taken as 1). */
  tokenRatio: number | null
  usage: Usage
}

export type Stop =
  | { kind: 'needs'; at: number; project: string; task: number; title: string; needs: string }
  | { kind: 'five' | 'week'; at: number }

export interface ForecastNumbers {
  /** Minutes of wall time, usage-limit waits included, on the p10 and p90 ratios. */
  low: number
  high: number
  /** Whole minutes, rounded down; n/a when the plan limits are not fully known and no stop is at the very start. */
  sure: number | Na
  /** On the median ratio, unless the sure time ends at another stop; null when none is predicted. */
  firstStop: Stop | null
  /** False when the weekly room is less than the work needs and its reset time is not known. */
  finishesThisWeek: boolean
  projects: number
}

export interface Forecast {
  /** null when the line is an n/a. */
  numbers: ForecastNumbers | null
  line: string
  notes: string[]
}

const MINUTE = 60_000
const FIVE_HOURS = 5 * 60 * MINUTE
const WEEK = 7 * 24 * 60 * MINUTE
/** Slack for floating point sums of tokens. */
const SLACK = 1e-6
/** Most turns of the playing loop before giving up, so tiny windows cannot hang Jarvis. */
const MAX_STEPS = 100_000

interface Window {
  kind: 'week' | 'five'
  /** Tokens left until `resets`; below 0 when the reserve line is already passed. */
  room: number
  /** Infinity when not known. */
  resets: number
  /** Room in each later window; Infinity when the rate is not known. */
  full: number
  every: number
}

interface Limits {
  /** Weekly first, so that it wins a tie. */
  windows: Window[]
  /** False when some part of the plan limits cannot be worked out. */
  complete: boolean
}

function limitsFrom(now: number, u: Usage, notes: string[]): Limits {
  if (u.readingAt === null || now - u.readingAt > STALE_MS) {
    notes.push(`${u.readingAt === null ? 'There is no plan reading' : 'The plan reading is too old'}, so no usage-limit waits are counted and the weekly limit is not checked.`)
    return { windows: [], complete: false }
  }
  const windows: Window[] = []
  let complete = true
  const missing = (note: string): void => {
    notes.push(note)
    complete = false
  }
  const add = (kind: Window['kind'], pct: number | null, resets: number | null, per: number | null, ceiling: number, every: number): void => {
    const name = kind === 'five' ? '5-hour' : 'weekly'
    if (pct === null || (resets !== null && resets <= now)) return missing(`There is no current ${name} reading, so the ${name} limit is not counted.`)
    // A line already passed needs no rate to be a stop.
    const passed = pct >= ceiling
    if (!passed && !per) return missing(`Jarvis has not yet learned how far its tokens move the ${name} figure, so the ${name} limit is not counted.`)
    if (!passed && kind === 'five' && resets === null) return missing('The 5-hour reset time is not known, so no 5-hour waits are counted.')
    if (passed && resets === null) missing(`The ${name} reserve line is already passed and its reset time is not known, so that wait is not counted.`)
    else if (passed && !per) missing(`The ${name} rate is not learned, so no ${name} waits are counted after the reset.`)
    const full = per && ceiling > 0 ? ceiling * per : Infinity
    windows.push({ kind, room: passed ? -1 : (ceiling - pct) * per!, resets: resets ?? Infinity, full, every })
  }
  // As in planGuard: 1% of a week cannot cost fewer tokens than 1% of 5 hours.
  const perWeek = Math.max(u.perPctWeek ?? 0, u.perPct ?? 0) || null
  add('week', u.weekPct, u.weekResets, perWeek, u.ceilingWeek, WEEK)
  add('five', u.fivePct, u.fiveResets, u.perPct, u.ceilingFive, FIVE_HOURS)
  return { windows, complete }
}

interface Span {
  project: RunProject
  task: RunTask
  /** 1-based place in the project's list. */
  place: number
  /** Working time from the start of the run, ms, waits left out. */
  start: number
  end: number
}

/** Each task starts as soon as everything it comes after has finished. */
function schedule(projects: RunProject[], ratio: number): Span[] {
  // A ratio of 0 would make a task take no time at all and its token rate endless.
  const r = Math.max(ratio, 1e-6)
  return projects.flatMap((project) => {
    const byId = new Map(project.tasks.map((t) => [t.id, t]))
    const ends = new Map<string, number>()
    const startOf = (t: RunTask): number => Math.max(0, ...t.after.map((a) => endOf(byId.get(a)!)))
    const endOf = (t: RunTask): number => {
      let end = ends.get(t.id)
      if (end === undefined) ends.set(t.id, (end = startOf(t) + t.minutes * r * MINUTE))
      return end
    }
    return project.tasks.map((task, i) => ({ project, task, place: i + 1, start: startOf(task), end: endOf(task) }))
  })
}

interface Played {
  /** Wall time, ms. */
  length: number
  /** In time order; at the same moment the user's come first, projects in priority order. */
  stops: Stop[]
  finishesThisWeek: boolean
}

/**
 * Plays the schedule against the usage limits. All projects pause together, so a wait moves everything after it.
 * null when it would take more than MAX_STEPS.
 */
function play(now: number, spans: Span[], tokenRatio: number, limits: Limits): Played | null {
  const points = [...new Set(spans.flatMap((s) => [s.start, s.end]))].sort((a, b) => a - b)
  /** The wall time at which each point of working time is reached. */
  const wall = new Map<number, number>()
  const windows = limits.windows.map((w) => ({ ...w }))
  const ranOut: Partial<Record<Window['kind'], number>> = {}
  let t = now
  let steps = 0
  let finishesThisWeek = true
  for (let i = 0; i < points.length; i++) {
    wall.set(points[i], t)
    if (i === points.length - 1) break
    const a = points[i]
    const b = points[i + 1]
    const rate = spans.filter((s) => s.start <= a && s.end >= b).reduce((n, s) => n + (s.task.tokens * tokenRatio) / (s.end - s.start), 0)
    let w = a
    while (w < b) {
      if (++steps > MAX_STEPS) return null
      for (const win of windows) {
        while (t >= win.resets) {
          if (++steps > MAX_STEPS) return null
          win.room = win.full
          win.resets = win.full === Infinity ? Infinity : win.resets + win.every
        }
      }
      // As far as the next reset, or less if a window runs out first.
      const nextReset = Math.min(Infinity, ...windows.map((win) => win.resets))
      const toReset = nextReset - t
      let done = Math.min(b - w, toReset)
      let hit: Window | null = null
      for (const win of windows) {
        if (rate * done <= win.room + SLACK) continue
        done = win.room > 0 ? win.room / rate : 0
        hit = win
      }
      for (const win of windows) win.room -= rate * done
      w = done === b - w ? b : w + done
      const reached = done === toReset ? nextReset : t + done
      if (!hit) {
        t = reached
        continue
      }
      ranOut[hit.kind] ??= t + done
      if (hit.resets === Infinity) {
        // No known reset to wait for.
        if (hit.kind === 'week') finishesThisWeek = false
        hit.room = Infinity
        t = reached
      } else t = hit.resets
    }
  }
  const stops: Stop[] = spans
    .filter((s) => s.task.needs)
    .map((s) => ({ kind: 'needs', at: wall.get(s.start)!, project: s.project.project, task: s.place, title: s.task.title, needs: s.task.needs! }))
  for (const kind of ['week', 'five'] as const) {
    const at = ranOut[kind]
    if (at !== undefined) stops.push({ kind, at })
  }
  // A stable sort: at the same moment the order above stands.
  stops.sort((x, y) => x.at - y.at)
  return { length: t - now, stops, finishesThisWeek }
}

const sameStop = (a: Stop, b: Stop): boolean => (a.kind === 'needs' && b.kind === 'needs' ? a.project === b.project && a.task === b.task : a.kind === b.kind)

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim()

/** HH:MM, with the weekday when it is not today. */
function when(ms: number, now: number): string {
  const d = new Date(ms)
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`
}

function stopText(s: Stop | null, now: number): string {
  if (!s) return 'no stop predicted'
  if (s.kind === 'needs') return `first likely stop: ${flat(s.project)} task ${s.task} (${flat(s.title)}) needs ${flat(s.needs).replace(/\.$/, '')}`
  return `first likely stop: the ${s.kind === 'five' ? '5-hour' : 'weekly'} usage limit at ${when(s.at, now)}`
}

function sentence(n: ForecastNumbers, now: number): string {
  const long = n.high >= 240
  // In a long forecast anything under an hour still reads in minutes.
  const unit = (v: number): 'min' | 'h' => (long && v >= 60 ? 'h' : 'min')
  const low = unit(n.low)
  const high = unit(n.high)
  const figure = (v: number): number => Math.round(unit(v) === 'h' ? v / 60 : v)
  const range = `${figure(n.low)}${low === high ? '' : ` ${low}`}–${figure(n.high)} ${high}`
  const sure = typeof n.sure === 'string' ? `sure time ${n.sure}` : `at least ${unit(n.sure) === 'h' ? Math.floor(n.sure / 60) : n.sure} ${unit(n.sure)} sure`
  const across = `${n.projects} project${n.projects === 1 ? '' : 's'}`
  const week = n.finishesThisWeek ? '' : '; the work does not finish before the weekly reset'
  return `${range} of agreed work across ${across}, ${sure}; ${stopText(n.firstStop, now)}${week}.`
}

export function forecast(i: ForecastInput): Forecast {
  const notes: string[] = []
  const projects = [...i.projects].sort((a, b) => a.priority - b.priority)
  const empty = projects.filter((p) => !p.tasks.length).map((p) => p.project)
  if (empty.length) notes.push(`No tasks agreed for ${empty.join(', ')}, so nothing is counted there.`)
  const withTasks = projects.filter((p) => p.tasks.length)
  const none = (code: string, why: string): Forecast => ({ numbers: null, line: na(code, why), notes })
  if (!withTasks.length) return none('FORECAST-NO-TASKS', 'no project in the run has any task.')
  if (!i.minutes) return none('FORECAST-NO-SPREAD', 'too few finished tasks to learn how long work really takes against its estimate.')
  if (i.tokenRatio === null) notes.push('No token ratio is learned yet, so token estimates are taken as they stand (ratio 1).')
  const limits = limitsFrom(i.now, i.usage, notes)
  const tokenRatio = i.tokenRatio ?? 1
  const at = (ratio: number): Played | null => play(i.now, schedule(withTasks, ratio), tokenRatio, limits)
  const fast = at(i.minutes.p10)
  const likely = at(i.minutes.median)
  const slow = at(i.minutes.p90)
  if (!fast || !likely || !slow) return none('FORECAST-TOO-MANY-WAITS', 'the work needs too many usage-limit windows to work out.')
  const end = fast.stops[0]
  const sure = Math.floor((end ? end.at - i.now : fast.length) / MINUTE + SLACK)
  const expected = likely.stops[0]
  const numbers: ForecastNumbers = {
    low: fast.length / MINUTE,
    high: slow.length / MINUTE,
    sure: limits.complete || (end && sure === 0) ? sure : na('SURE-LIMITS-UNKNOWN', 'plan limits could not be read'),
    // The sure time never ends at a stop that goes unnamed.
    firstStop: end && !(expected && sameStop(end, expected)) ? end : (expected ?? null),
    finishesThisWeek: likely.finishesThisWeek,
    projects: withTasks.length
  }
  return { numbers, line: sentence(numbers, i.now), notes }
}
