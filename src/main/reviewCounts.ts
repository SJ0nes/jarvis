// The daily review's counting (improvement protocol, task 2): one day's tokens, idle time, delegation and monitoring,
// worked out from the text of Jarvis's logs. Pure: no files, no clock, no model calls. A value the logs cannot give is
// an `n/a (CODE): why` string, never a guess.
import type { DirectorAction } from './away.ts'
import { billable, taskSpans, type TaskEvent, type TaskSpan } from './breakdown.ts'
import { countRefusals, na, taskRows } from './debrief.ts'
import type { ReviewEvent } from './events.ts'
import { RETENTION_MS, type Row } from './ledger.ts'
import { dayOf } from './scorecard.ts'

/** Each is the raw text of the whole file; null when it is absent or cannot be read. */
export interface DayLogs {
  events: string | null
  tasks: string | null
  ledger: string | null
  actions: string | null
  refusals: string | null
  /** Taken with the others; none of the measures reads it yet. */
  answers: string | null
  /** The rotated files (usage-ledger.old.jsonl, refusals.old.jsonl), when there are any. */
  ledgerOld?: string | null
  refusalsOld?: string | null
}

type Num = number | string
type Figures = { tokens: Num; minutes: Num }
export type Reason = 'finished' | 'stuck' | 'helper' | 'guard' | 'user'
const REASONS: Reason[] = ['finished', 'stuck', 'helper', 'guard', 'user']
const KINDS = ['started', 'nudged', 'retasked', 'extended', 'stopped', 'closed', 'answered', 'pushed'] as const
const MIN = 60_000
const LIST_FROM_MS = 5 * MIN
/** The `closed` action is logged just after the task-end line it goes with. */
const CLOSE_SLACK_MS = MIN
const TOP = 5

export interface TaskTokens {
  taskId: string
  lead: string
  model: string
  effort: string
  outcome: string
  estimate: Figures
  budget: Figures
  tokens: Num
  byModel: Record<string, number> | string
  helperShare: Num
  actual: Figures
  tokenRatio: Num
  minuteRatio: Num
  /** This day, and no other, answers for it: the day it ended. */
  inDay: boolean
}
export interface Stretch { lead: string; reason: Reason; why: string; from: string; to: string; minutes: Num; open: boolean }
export interface Helper { lead: string; helper: string; model: string; minutes: Num; pastDue: boolean | string; overMinutes: Num; running: boolean; /** The day it ended or, still running, went past due. */ inDay: boolean }
export interface Group {
  model: string
  effort: string
  tasks: number
  outcomes: Record<string, number>
  medianMinuteRatio: Num
  medianTokenRatio: Num
  nudges: Num
  refusals: Num
  /** The same two over only the tasks that ended in the day. */
  inDay: { tasks: number; refusals: Num }
  extensions: number
  redirected: number
  stopped: Num
  restarts: { count: number; inferred: true } | string
}
export interface Goal { lead: string; taskId: string | null; via: string; state: 'sent' | 'gave-up' | 'not-sent'; minutes: Num; until?: 'stopped' | 'exited' | 'window-end' }
export interface Gaps { taskId: string; lead: string; finishToClose: Num; closeToNext: Num; reportToDelivered: Num }
export type Spread = { median: Num; worst: Num }
export interface RunCounts {
  /** The run's start time, which is its id. */
  run: string
  /** Whether it had not ended by the end of the day, or by now. */
  open: boolean
  prompts: Num
  /** An unattended run should ask nothing. */
  flagged: boolean
  parked: Num
  parkedMinutes: string
  /** Hung turns: stopped with Escape, told to carry on, and handed to the Director instead. */
  hung: { stopped: number; carriedOn: number; toldDirector: number } | string
  /** Minutes: the last forecast made before the run, against how long it took with every task done. */
  forecast: { low: number; high: number; actual: Num; within: boolean | string } | string
  /** `lateMinutes` is the actual stop less the predicted one; negative is earlier. */
  firstStop: { predicted: string; actual: string; lateMinutes: Num } | string
}
export interface Unattended {
  /** Runs open at any time in the day, each counted from its start to the end of the day. */
  runs: RunCounts[]
  /** Idle stretches with runnable work that ended in the day; one still going is not in it. */
  idle: { stretches: number; minutes: number } | string
  addedTasks: number
  overturned: string
  todos: { added: number; done: number; ageDays: Spread }
}
export interface DayCounts {
  day: string
  unattended: Unattended | string
  /** Time of the first event in the whole log, so partial coverage shows. */
  eventsFrom: string
  /** The day's tasks (started or ended in it), each over its whole span; the totals are over those. */
  tokens: { tasks: TaskTokens[]; top: TaskTokens[]; total: { tokens: Num; helperShare: Num } } | string
  idle: { stretches: Stretch[]; totals: Record<Reason, number>; worst: Stretch[]; overnightUser: { minutes: number; stretches: { lead: string; minutes: number }[] }; open: Stretch[] } | string
  helpers: Helper[] | string
  /** The day's stops by the Director, in a task or not, and restarts after them; the user's panel stops write no action. */
  delegation: { groups: Group[] | string; actions: Record<(typeof KINDS)[number], number> | string; directorStops: Num; directorRestarts: Group['restarts'] }
  monitoring: {
    goals: Goal[]
    tasks: { list: Gaps[]; finishToClose: Spread; closeToNext: Spread; reportToDelivered: Spread } | string
    undelivered: { lead: string; taskId: string | null; report: string; at: string }[]
    deliveredMeans: string
    approvals: { asked: number; yes: number; no: number; used: number; unusable: number; answeredNeverUsed: { item: string; lead: string; stoppedAfter: boolean | string }[] }
    incidents: { lead: string; by: string; text: string }[]
  } | string
}

type Event = ReviewEvent & { t: number }
type Of<K extends ReviewEvent['kind']> = Extract<Event, { kind: K }>
type TaskLog = TaskEvent & { project?: string; chosenBy?: string;budget?: Partial<Figures>; used?: { tokens?: unknown; minutes?: unknown }; estimate?: { tokens?: unknown; minutes?: unknown } }

/** The objects of a JSONL log; bad lines are skipped. */
function parse<T>(text: string): T[] {
  return text.split('\n').flatMap((l) => {
    try {
      const x: unknown = JSON.parse(l)
      return x && typeof x === 'object' && !Array.isArray(x) ? [x as T] : []
    } catch {
      return []
    }
  })
}

const round = (ms: number): number => Math.round(ms / (MIN / 10)) / 10
const iso = (t: number): string => new Date(t).toISOString()
const num = (v: unknown, code: string, why: string): Num => (typeof v === 'number' && Number.isFinite(v) ? v : na(code, why))
const ratio = (a: Num, b: Num): Num => (typeof a !== 'number' ? a : typeof b !== 'number' ? b : b > 0 ? a / b : na('ZERO-ESTIMATE', 'the estimate is 0.'))

function spread(values: Num[]): Spread {
  const v = values.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b)
  if (!v.length) {
    const none = na('NO-VALUE', 'no task has one.')
    return { median: none, worst: none }
  }
  const mid = v.length >> 1
  return { median: v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2, worst: v[v.length - 1] }
}

interface Window { from: number; to: number; finished: boolean; has: (t: number) => boolean }

function windowOf(day: string, now: number): Window & { night: [number, number][] } {
  const [y, m, d] = day.split('-').map(Number)
  const local = (date: number, hour = 0): number => new Date(y, m - 1, date, hour).getTime()
  const from = local(d)
  const full = local(d + 1)
  const to = Math.min(full, now)
  return { from, to, finished: now >= full, has: (t) => t >= from && t < full && t <= now && dayOf(t) === day, night: [[from, local(d, 7)], [local(d, 23), full]] }
}

// ---- tasks ----
interface Task { span: TaskSpan; id: string; lead: string; start: TaskLog; end: TaskLog | undefined; endedAt: number; nextStart: number; inDay: boolean }

/** The day's tasks: started in it, or ended in it by a task-end or by the lead's next start. */
function dayTasks(log: TaskLog[], w: Window, now: number): Task[] {
  const spans = taskSpans(log, now)
  return spans.flatMap((span) => {
    const start = span.start as TaskLog
    const end = span.end as TaskLog | undefined
    const t1 = span.outcome === 'running' ? Math.min(span.t1, w.to) : span.t1
    const endedAt = end?.at ? Date.parse(end.at) : t1
    const later = spans.filter((x) => x.start.lead === start.lead && x.t0 > span.t0).sort((a, b) => a.t0 - b.t0)
    const next = later[0]
    // A retask always records the old task's end, so a missing end with a new start days later is a crash.
    const lost = !end && span.outcome === 'redirected' && next && (next.start as TaskLog).chosenBy !== 'retask' && dayOf(next.t0) !== dayOf(span.t0)
    const outcome = lost ? na('NO-TASK-END', 'no end is recorded.') : span.outcome
    // With no end known, the day it started is the only one it is in.
    const inDay = lost ? w.has(span.t0) : span.outcome !== 'running' && w.has(endedAt)
    const task: Task = { inDay, span: { ...span, t1, outcome: outcome as TaskSpan['outcome'] }, id: start.taskId!, lead: start.lead!, start, end, endedAt, nextStart: next?.t0 ?? Infinity }
    return w.has(span.t0) || (!lost && span.outcome !== 'running' && w.has(endedAt)) ? [task] : []
  })
}

function taskTokens(task: Task, log: TaskLog[], rows: Row[] | null, now: number): TaskTokens {
  const { span, start, end } = task
  const noRows = rows === null
    ? na('LEDGER-UNREADABLE', 'the usage ledger cannot be read.')
    : span.t0 < now - RETENTION_MS
      ? na('LEDGER-PRUNED', 'the task started before the days the usage ledger keeps.')
      : rows.length && rows.every((r) => r.t > span.t0)
        ? na('LEDGER-NOT-COVERED', 'the task started before the earliest usage ledger row available.')
        : null
  const mine = noRows ? [] : taskRows(rows!, span)
  const missing = noRows ?? (mine.length ? null : na('NO-LEDGER-ROWS', 'the usage ledger has no model calls for this task.'))
  const total = mine.reduce((n, r) => n + billable(r), 0)
  const byModel: Record<string, number> = {}
  for (const r of mine) byModel[r.m] = (byModel[r.m] ?? 0) + billable(r)
  const noEstimate = (v: unknown): Num => num(v, 'NO-ESTIMATE', 'none was recorded.')
  const budget = end?.budget ?? log.filter((e) => e.kind === 'task-extend' && e.taskId === task.id).at(-1)?.budget ?? start.budget
  const noBudget = (v: unknown): Num => num(v, 'NO-BUDGET', 'none was recorded.')
  const used = (v: unknown): Num => (end ? num(v, 'NOT-RECORDED', 'the task end records none.') : na('NO-TASK-END', 'no end is recorded.'))
  const estimate = { tokens: noEstimate(start.estimate?.tokens), minutes: noEstimate(start.estimate?.minutes) }
  const actual = { tokens: used(end?.used?.tokens), minutes: used(end?.used?.minutes) }
  return {
    taskId: task.id,
    lead: task.lead,
    model: start.model ?? na('NOT-RECORDED', 'no model was recorded.'),
    effort: start.effort ?? na('NOT-RECORDED', 'no effort was recorded.'),
    outcome: span.outcome,
    estimate,
    budget: { tokens: noBudget(budget?.tokens), minutes: noBudget(budget?.minutes) },
    tokens: missing ?? total,
    byModel: missing ?? byModel,
    helperShare: missing ?? (total ? mine.filter((r) => r.k === 'sub').reduce((n, r) => n + billable(r), 0) / total : na('ZERO-TOKENS', 'its model calls used no tokens.')),
    actual,
    tokenRatio: ratio(actual.tokens, estimate.tokens),
    minuteRatio: ratio(actual.minutes, estimate.minutes),
    inDay: task.inDay
  }
}

function dayTokens(list: TaskTokens[], ledger: string | null): DayCounts['tokens'] {
  const known = list.filter((t): t is TaskTokens & { tokens: number; helperShare: number } => typeof t.tokens === 'number')
  const total = known.reduce((n, t) => n + t.tokens, 0)
  const missing = ledger === null
    ? na('LEDGER-UNREADABLE', 'the usage ledger cannot be read.')
    : known.length < list.length ? na('PARTIAL', `${list.length - known.length} of ${list.length} tasks have no token figure.`) : null
  const sub = known.reduce((n, t) => n + (typeof t.helperShare === 'number' ? t.helperShare * t.tokens : 0), 0)
  return {
    tasks: list,
    top: [...known].sort((a, b) => b.tokens - a.tokens).slice(0, TOP),
    total: { tokens: missing ?? total, helperShare: missing ?? (total ? Math.round(sub) / total : na('ZERO-TOKENS', 'no tokens were used.')) }
  }
}

// ---- idle ----
function reasonOf(e: Of<'lead-state'>): Reason | null {
  if (e.state === 'idle') return e.why === 'finished' ? 'finished' : 'stuck'
  if (e.state === 'waiting-helper') return 'helper'
  if (e.state === 'waiting-guard') return 'guard'
  return e.state === 'waiting-user' ? 'user' : null
}

function idleTime(events: Event[], w: ReturnType<typeof windowOf>): DayCounts['idle'] {
  const states = events.filter((e): e is Of<'lead-state'> => e.kind === 'lead-state')
  if (!states.some((e) => w.has(e.t))) return na('NO-LEAD-STATE', 'no lead-state lines were recorded in the day.')
  const stretches: Stretch[] = []
  const open: Stretch[] = []
  const night: { lead: string; minutes: number }[] = []
  const totals: Record<Reason, number> = { finished: 0, stuck: 0, helper: 0, guard: 0, user: 0 }
  let nightMs = 0

  const add = (lead: string, reason: Reason, whys: Set<string>, start: number, end: number | null): void => {
    const noEnd = end === null
    if (start >= w.to) return
    const from = Math.max(start, w.from)
    const to = Math.min(end ?? w.to, w.to)
    const base = { lead, reason, why: [...whys].filter(Boolean).join(', '), from: iso(from), open: noEnd }
    if (noEnd && w.finished) {
      open.push({ ...base, to: na('NO-END', 'no later line is recorded.'), minutes: na('NO-END', 'no later line is recorded.') })
      return
    }
    if (to <= from) return
    const overnight = reason === 'user' ? w.night.reduce((n, [a, b]) => n + Math.max(0, Math.min(to, b) - Math.max(from, a)), 0) : 0
    const counted = to - from - overnight
    const s: Stretch = { ...base, to: iso(to), minutes: round(counted) }
    if (noEnd) open.push(s)
    if (overnight >= LIST_FROM_MS) {
      night.push({ lead, minutes: round(overnight) })
      nightMs += overnight
    }
    if (counted >= LIST_FROM_MS) {
      stretches.push(s)
      totals[reason] += counted
    }
  }

  for (const lead of new Set(states.map((e) => e.lead))) {
    let cur: { reason: Reason; from: number; whys: Set<string> } | null = null
    let prev: Of<'lead-state'> | undefined
    for (const e of states.filter((x) => x.lead === lead).sort((a, b) => a.t - b.t)) {
      const reason = reasonOf(e)
      // A session starting over with no `exited` line before it: the app or the lead crashed, at a time nobody wrote down.
      const crashed = e.why === 'starting' && prev && (prev.taskId !== e.taskId || (prev.state === 'idle' && prev.why !== 'starting'))
      prev = e
      if (cur && crashed) {
        if (e.t > w.from && cur.from < w.to) {
          const unknown = na('END-UNKNOWN', 'the lead started again with no end recorded.')
          open.push({ lead, reason: cur.reason, why: [...cur.whys].filter(Boolean).join(', '), from: iso(Math.max(cur.from, w.from)), to: unknown, minutes: unknown, open: true })
        }
        cur = null
      }
      if (cur && cur.reason === reason) {
        cur.whys.add(e.why)
        continue
      }
      if (cur) add(lead, cur.reason, cur.whys, cur.from, e.t)
      cur = reason ? { reason, from: e.t, whys: new Set([e.why]) } : null
    }
    if (cur) add(lead, cur.reason, cur.whys, cur.from, null)
  }
  for (const r of REASONS) totals[r] = round(totals[r])
  stretches.sort((a, b) => a.from.localeCompare(b.from))
  return { stretches, totals, worst: [...stretches].sort((a, b) => (b.minutes as number) - (a.minutes as number)).slice(0, 3), overnightUser: { minutes: round(nightMs), stretches: night }, open }
}

function helperRuns(events: Event[], w: Window, now: number): Helper[] {
  const ends = events.filter((e): e is Of<'helper-end'> => e.kind === 'helper-end')
  return events.filter((e): e is Of<'helper-start'> => e.kind === 'helper-start').flatMap((s): Helper[] => {
    // A helper written off as quiet that comes back is ended again: the last line stands.
    const end = ends.filter((e) => e.lead === s.lead && e.helper === s.helper && e.t >= s.t).at(-1)
    if (s.t >= w.to || (end ? end.t < w.from : w.finished && !w.has(s.t))) return []
    const due = Date.parse(s.due)
    const base = { lead: s.lead, helper: s.helper, model: s.model }
    const over = (t: number): { pastDue: boolean | string; overMinutes: Num } => {
      const noDue = na('NO-DUE', 'no due time was recorded.')
      return Number.isNaN(due) ? { pastDue: noDue, overMinutes: noDue } : { pastDue: t > due, overMinutes: round(Math.max(0, t - due)) }
    }
    if (end) return [{ ...base, minutes: round(end.t - s.t), ...over(end.t), running: false, inDay: w.has(end.t) }]
    if (!w.finished && s.t >= w.from) return [{ ...base, minutes: round(now - s.t), ...over(now), running: true, inDay: w.has(due) }]
    const lost = na('NO-HELPER-END', 'end not recorded.')
    return [{ ...base, minutes: lost, pastDue: lost, overMinutes: lost, running: false, inDay: false }]
  })
}

// ---- delegation ----
const noActionLog = (): string => na('NO-ACTION-LOG', "the Director's action log cannot be read.")

/** Whether the project was started or retasked again later in the day: all the logs can show of a restart. */
const startedAgain = (actions: DirectorAction[], project: string, at: number, w: Window): boolean =>
  actions.some((a) => (a.kind === 'started' || a.kind === 'retasked') && a.at > at && w.has(a.at) && a.project?.toLowerCase() === project.toLowerCase())

/** The Director's stops of a lead (a cancelled queued start names none) and how many had a restart after them. */
function dayStops(actions: DirectorAction[] | null, w: Window): Pick<DayCounts['delegation'], 'directorStops' | 'directorRestarts'> {
  if (!actions) return { directorStops: noActionLog(), directorRestarts: noActionLog() }
  const stops = actions.filter((a) => a.kind === 'stopped' && a.lead && w.has(a.at))
  const restarts = stops.some((a) => !a.project)
    ? na('NO-PROJECT', "a stop's project is not recorded.")
    : { count: stops.filter((a) => startedAgain(actions, a.project!, a.at, w)).length, inferred: true as const }
  return { directorStops: stops.length, directorRestarts: restarts }
}

/** The lines of the current refusals log alone cannot count a task that began before its first one. */
function refusalsOf(logs: DayLogs, t: Task): Num {
  const { refusals, refusalsOld = null } = logs
  if (refusals !== null && refusalsOld === null) {
    const times = parse<{ at?: unknown }>(refusals).flatMap((r) => (typeof r.at === 'number' ? [r.at] : []))
    if (times.length && times.every((at) => at > t.span.t0)) return na('REFUSALS-NOT-COVERED', 'the refusals log starts after the task and no rotated one was given.')
  }
  return countRefusals(refusals, refusalsOld, t.lead, t.span.t0, t.span.t1)
}

function groupsOf(tasks: Task[], figures: TaskTokens[], log: TaskLog[], actions: DirectorAction[] | null, logs: DayLogs, w: Window): Group[] {
  const noActions = noActionLog()
  const groups = new Map<string, number[]>()
  tasks.forEach((_, i) => {
    const key = JSON.stringify([figures[i].model, figures[i].effort])
    groups.set(key, [...(groups.get(key) ?? []), i])
  })
  /** Whether the task was stopped, and whether its project was started again later in the day. */
  const stop = (t: Task): { stopped: boolean; restarted: boolean | string } => {
    const mine = actions!.filter((a) => a.kind === 'stopped' && a.lead === t.lead && a.at >= t.span.t0 && a.at < t.nextStart)
    const inSpan = mine.find((a) => a.at <= t.span.t1)
    if (t.span.outcome !== 'stopped' && !inSpan) return { stopped: false, restarted: false }
    const at = (inSpan ?? mine[0])?.at ?? t.endedAt
    const project = (inSpan ?? mine[0])?.project ?? t.end?.project
    if (!project) return { stopped: true, restarted: na('NO-PROJECT', "a stopped task's project is not recorded.") }
    return { stopped: true, restarted: startedAgain(actions!, project, at, w) }
  }
  const sum = (values: Num[]): Num => values.find((v) => typeof v === 'string') ?? (values as number[]).reduce((a, b) => a + b, 0)
  return [...groups.values()].map((ids) => {
    const mine = ids.map((i) => tasks[i])
    const outcomes: Record<string, number> = {}
    for (const t of mine) outcomes[t.span.outcome] = (outcomes[t.span.outcome] ?? 0) + 1
    const stops = actions && mine.map(stop)
    const unknown = stops?.map((s) => s.restarted).find((r): r is string => typeof r === 'string')
    return {
      model: figures[ids[0]].model,
      effort: figures[ids[0]].effort,
      tasks: mine.length,
      outcomes,
      medianMinuteRatio: spread(ids.map((i) => figures[i].minuteRatio)).median,
      medianTokenRatio: spread(ids.map((i) => figures[i].tokenRatio)).median,
      nudges: actions ? mine.reduce((n, t) => n + actions.filter((a) => a.kind === 'nudged' && a.lead === t.lead && a.at >= t.span.t0 && a.at <= t.span.t1).length, 0) : noActions,
      refusals: sum(mine.map((t) => refusalsOf(logs, t))),
      inDay: { tasks: mine.filter((t) => t.inDay).length, refusals: sum(mine.filter((t) => t.inDay).map((t) => refusalsOf(logs, t))) },
      extensions: log.filter((e) => e.kind === 'task-extend' && mine.some((t) => t.id === e.taskId)).length,
      redirected: outcomes.redirected ?? 0,
      stopped: stops ? stops.filter((s) => s.stopped).length : noActions,
      restarts: !stops ? noActions : unknown ?? { count: stops.filter((s) => s.restarted === true).length, inferred: true as const }
    }
  })
}

// ---- monitoring ----
function goalsOf(events: Event[], actions: DirectorAction[] | null, w: Window): Goal[] {
  // queued and sent share one member of ReviewEvent, so they are picked out together.
  type G = Of<'goal-queued' | 'goal-sent' | 'goal-gave-up'>
  const goals = events.filter((e): e is G => e.kind === 'goal-queued' || e.kind === 'goal-sent' || e.kind === 'goal-gave-up')
  return goals.flatMap((q, i): Goal[] => {
    if (q.kind !== 'goal-queued' || !w.has(q.t)) return []
    const base = { lead: q.lead, taskId: q.taskId, via: q.via }
    const mine = goals.slice(i + 1).filter((e) => e.lead === q.lead && e.taskId === q.taskId)
    const again = mine.findIndex((e) => e.kind === 'goal-queued')
    const fate = again < 0 ? mine : mine.slice(0, again)
    // A goal typed but never picked up is given up afterwards, and that is what became of it.
    const last = fate.find((e) => e.kind === 'goal-gave-up') ?? fate[0]
    if (last) return [{ ...base, state: last.kind === 'goal-sent' ? 'sent' : 'gave-up', minutes: round(last.t - q.t) }]
    const inReach = (t: number): boolean => t >= q.t && t <= w.to
    const stopped = actions?.find((a) => a.kind === 'stopped' && a.lead === q.lead && inReach(a.at))?.at ?? Infinity
    const exited = events.find((e) => e.kind === 'lead-state' && e.state === 'exited' && e.lead === q.lead && inReach(e.t))?.t ?? Infinity
    const end = Math.min(stopped, exited)
    // Without the action log a stop before the window's end would go unseen.
    if (end === Infinity && actions === null) return [{ ...base, state: 'not-sent', minutes: na('NO-ACTION-LOG', "the Director's action log cannot be read.") }]
    const until = end === Infinity ? 'window-end' : stopped <= exited ? 'stopped' : 'exited'
    return [{ ...base, state: 'not-sent', minutes: round(Math.min(end, w.to) - q.t), until }]
  })
}

function gapsOf(tasks: Task[], events: Event[], actions: DirectorAction[] | null, w: Window): Gaps[] {
  return tasks.filter((t) => t.end && w.has(t.endedAt)).map((t) => {
    const closed = actions?.find((a) => a.kind === 'closed' && a.lead === t.lead && a.at >= t.span.t0 && a.at <= t.endedAt + CLOSE_SLACK_MS && a.at < t.nextStart)?.at ?? t.endedAt
    const before = events.filter((e): e is Of<'lead-state'> => e.kind === 'lead-state' && e.lead === t.lead && e.t <= closed).at(-1)
    const finished = before?.state === 'idle' && before.taskId === t.id ? before : undefined
    // Each turn's end makes a report; the final one is the one that has to arrive.
    const report = events.filter((e): e is Of<'report'> => e.kind === 'report' && e.taskId === t.id).at(-1)
    const delivery = report && events.find((e) => e.kind === 'report-delivered' && e.report === report.report)
    return {
      taskId: t.id,
      lead: t.lead,
      finishToClose: finished ? round(closed - finished.t) : na('NO-FINISH', "the lead's last line before the close is not this task going idle."),
      closeToNext: t.nextStart === Infinity ? na('NO-NEXT-TASK', "the lead has no later task.") : round(t.nextStart - closed),
      reportToDelivered: !report ? na('NO-REPORT', 'no report is recorded for this task.') : delivery ? round(delivery.t - report.t) : na('NOT-DELIVERED', 'no delivery of the last report is recorded.')
    }
  })
}

/**
 * Whether the lead was stopped after `from`. A panel stop writes no action, and its `exited` line reads like any other
 * exit, so the task ends and the approval lines have to say which it was.
 */
function stoppedAfter(lead: string, from: number, events: Event[], log: TaskLog[], actions: DirectorAction[] | null, w: Window): boolean | string {
  const after = (t: number): boolean => t >= from && t <= w.to
  const mine = events.filter((e) => 'lead' in e && e.lead === lead && after(e.t))
  const unused = (why: string): boolean => mine.some((e) => e.kind === 'approval-unusable' && e.why === `not used: ${why}`)
  const states = mine.filter((e): e is Of<'lead-state'> => e.kind === 'lead-state')
  const exits = states.filter((e) => e.state === 'exited')
  const ends = log.filter((e) => e.kind === 'task-end' && e.lead === lead && after(Date.parse(e.at ?? '')))
  // An exit's line names a task only when that task was still open, so only then did the exit write its end.
  const wroteBy = (x: Of<'lead-state'>, e: TaskLog): boolean => !!x.taskId && e.taskId === x.taskId && Date.parse(e.at!) <= x.t
  // A panel stop ends the task and then the session. close_task writes the same end and leaves the lead running.
  const panel = (e: TaskLog): boolean => {
    const t = Date.parse(e.at!)
    if (!actions || actions.some((a) => a.kind === 'closed' && a.lead === lead && a.at >= t && a.at <= t + CLOSE_SLACK_MS)) return false
    return states.find((s) => s.t >= t && (s.state === 'working' || s.state === 'exited'))?.state === 'exited'
  }
  const stoppedEnd = ends.some((e) => e.outcome === 'stopped' && (exits.some((x) => wroteBy(x, e)) || panel(e)))
  if (actions?.some((a) => a.kind === 'stopped' && a.lead === lead && after(a.at)) || unused('lead stopped') || stoppedEnd) return true
  const ownExit = (x: Of<'lead-state'>): boolean => ends.some((e) => (e.outcome === 'exited' || e.outcome === 'failed') && wroteBy(x, e))
  if (!unused('lead exited') && exits.some((x) => !ownExit(x)))
    return na('EXIT-CAUSE-UNKNOWN', 'the lead exited and no line says whether it was stopped.')
  return actions ? false : noActionLog()
}

function monitoringOf(events: Event[], tasks: Task[] | string, log: TaskLog[], actions: DirectorAction[] | null, w: Window): DayCounts['monitoring'] {
  const today = events.filter((e) => w.has(e.t))
  const delivered = new Set(events.flatMap((e) => (e.kind === 'report-delivered' ? [e.report] : [])))
  const used = new Set(events.flatMap((e) => (e.kind === 'approval-used' ? [e.item] : [])))
  const decided = today.filter((e): e is Of<'approval-decided'> => e.kind === 'approval-decided')
  const count = (kind: ReviewEvent['kind']): number => today.filter((e) => e.kind === kind).length
  const list = typeof tasks === 'string' ? null : gapsOf(tasks, events, actions, w)
  const unused = new Map(decided.filter((e) => e.yes && !used.has(e.item)).map((e) => [e.item, e]))
  return {
    goals: goalsOf(events, actions, w),
    tasks: list
      ? { list, finishToClose: spread(list.map((g) => g.finishToClose)), closeToNext: spread(list.map((g) => g.closeToNext)), reportToDelivered: spread(list.map((g) => g.reportToDelivered)) }
      : (tasks as string),
    undelivered: today.flatMap((e) => (e.kind === 'report' && !delivered.has(e.report) ? [{ lead: e.lead, taskId: e.taskId, report: e.report, at: iso(e.t) }] : [])),
    deliveredMeans: 'Delivered means sent or spoken, not heard.',
    approvals: {
      asked: count('approval-asked'),
      yes: decided.filter((e) => e.yes).length,
      no: decided.filter((e) => !e.yes).length,
      used: count('approval-used'),
      unusable: count('approval-unusable'),
      answeredNeverUsed: [...unused.values()].map((e) => ({
        item: e.item,
        lead: e.lead,
        stoppedAfter: stoppedAfter(e.lead, e.t, events, log, actions, w)
      }))
    },
    incidents: today.flatMap((e) => (e.kind === 'incident' ? [{ lead: e.lead, by: e.by, text: e.text }] : []))
  }
}

// ---- unattended runs ----
type RunEvent = Of<'run-start' | 'run-end' | 'prompt-shown' | 'parked' | 'hung-restart'>

function forecastAgainst(f: Of<'forecast'> | undefined, end: Of<'run-end'> | undefined): RunCounts['forecast'] {
  if (!f) return na('NO-FORECAST', 'no forecast is recorded before the run.')
  if (f.low === null || f.high === null) return f.why ?? na('NO-FORECAST', 'the forecast gave no range.')
  const actual = !end
    ? na('RUN-OPEN', 'the run has not ended.')
    : end.notDone ? na('NOT-ALL-DONE', 'the run ended with tasks not done, so its length is not the time the work took.') : end.minutes
  return { low: f.low, high: f.high, actual, within: typeof actual === 'number' ? actual >= f.low && actual <= f.high : actual }
}

function firstStopAgainst(f: Of<'forecast'> | undefined, park: Of<'parked'> | undefined, ended: boolean): RunCounts['firstStop'] {
  if (!f) return na('NO-FORECAST', 'no forecast is recorded before the run.')
  if (f.low === null) return f.why ?? na('NO-FORECAST', 'the forecast gave no figures.')
  const s = f.firstStop
  const predicted = s ? `${s.kind}${s.project ? ` in ${s.project}` : ''} at ${s.at}` : 'none'
  const noPark = ended ? na('NO-STOP-RECORDED', 'no park is recorded in the run.') : na('RUN-OPEN', 'no park yet and the run has not ended.')
  const actual = park ? `park in ${park.project} at ${iso(park.t)}` : noPark
  const lateMinutes = !s
    ? na('NONE-PREDICTED', 'no stop was predicted.')
    : s.kind !== 'needs'
      ? na('NO-SOURCE', 'no event records a stop at a usage limit.')
      : !park ? noPark : park.project !== s.project ? na('OTHER-PROJECT', 'the first park was in another project.') : round(park.t - Date.parse(s.at))
  return { predicted, actual, lateMinutes }
}

function unattendedOf(events: Event[], w: Window): Unattended {
  const upTo = events.filter((e) => e.t <= w.to)
  const ofRun = upTo.filter((e): e is RunEvent => e.kind === 'run-start' || e.kind === 'run-end' || e.kind === 'prompt-shown' || e.kind === 'parked' || e.kind === 'hung-restart')
  const forecasts = upTo.filter((e): e is Of<'forecast'> => e.kind === 'forecast')
  const ids = [...new Set(ofRun.map((e) => e.run))].sort()
  let before = -Infinity
  const runs = ids.flatMap((run): RunCounts[] => {
    const mine = ofRun.filter((e) => e.run === run)
    const from = Date.parse(run)
    const end = mine.find((e): e is Of<'run-end'> => e.kind === 'run-end')
    // A forecast made before the last run ended was about that one.
    const f = forecasts.filter((e) => e.t > before && e.t <= from).at(-1)
    before = end?.t ?? from
    if (end && end.t < w.from) return []
    const started = mine.some((e) => e.kind === 'run-start')
    const parks = mine.filter((e): e is Of<'parked'> => e.kind === 'parked')
    const prompts = mine.filter((e) => e.kind === 'prompt-shown').length
    const noStart = na('NO-RUN-START', "the run's start was not recorded, so a count could be short.")
    const steps = mine.filter((e): e is Of<'hung-restart'> => e.kind === 'hung-restart').map((e) => e.step)
    const stopped = steps.filter((s) => s === 'escape').length
    const carriedOn = steps.filter((s) => s === 'carry-on').length
    return [{
      run,
      open: !end,
      hung: started ? { stopped, carriedOn, toldDirector: steps.length - stopped - carriedOn } : noStart,
      prompts: started ? prompts : noStart,
      flagged: prompts > 0,
      parked: started ? parks.length : noStart,
      parkedMinutes: na('NO-SOURCE', 'nothing records an unpark.'),
      forecast: forecastAgainst(f, end),
      firstStop: firstStopAgainst(f, parks[0], !!end)
    }]
  })
  const today = upTo.filter((e) => w.has(e.t))
  const idle = today.filter((e): e is Of<'idle-runnable'> => e.kind === 'idle-runnable')
  const done = today.filter((e): e is Of<'todo-done'> => e.kind === 'todo-done')
  return {
    runs,
    idle: idle.length
      ? { stretches: idle.length, minutes: Math.round(idle.reduce((n, e) => n + e.minutes, 0) * 10) / 10 }
      : runs.length ? na('NONE-RECORDED', 'no finished stretch of a live lead is recorded.') : na('NO-RUN', 'no run was open in the day.'),
    addedTasks: today.filter((e) => e.kind === 'added-task').length,
    overturned: na('NO-SOURCE', 'a saved run agreement does not say who removed a task.'),
    todos: {
      added: today.filter((e) => e.kind === 'todo-added').length,
      done: done.length,
      ageDays: spread(done.map((e) => {
        const age = e.t - Date.parse(e.addedAt)
        return Number.isFinite(age) ? Math.round(age / 8_640_000) / 10 : na('NO-ADDED-TIME', 'when it was added is not recorded.')
      }))
    }
  }
}

/** Where each event kind is counted, or why it is not. A new kind in events.ts fails the typecheck until it is here (A12). */
export const EVENT_MEASURES: Record<ReviewEvent['kind'], { measure: Exclude<keyof DayCounts, 'day' | 'eventsFrom'> } | { why: string }> = {
  'run-start': { measure: 'unattended' },
  'run-end': { measure: 'unattended' },
  'prompt-shown': { measure: 'unattended' },
  parked: { measure: 'unattended' },
  unparked: { why: 'Nothing unparks yet, so time parked shows n/a.' },
  'added-task': { measure: 'unattended' },
  'added-task-overturned': { why: 'Nothing records who removed a task yet, so overturned shows n/a.' },
  'todo-added': { measure: 'unattended' },
  'todo-done': { measure: 'unattended' },
  forecast: { measure: 'unattended' },
  'idle-runnable': { measure: 'unattended' },
  'hung-restart': { measure: 'unattended' },
  'lead-state': { measure: 'idle' },
  'goal-queued': { measure: 'monitoring' },
  'goal-sent': { measure: 'monitoring' },
  'goal-gave-up': { measure: 'monitoring' },
  'helper-start': { measure: 'helpers' },
  'helper-end': { measure: 'helpers' },
  'approval-asked': { measure: 'monitoring' },
  'approval-decided': { measure: 'monitoring' },
  'approval-used': { measure: 'monitoring' },
  'approval-unusable': { measure: 'monitoring' },
  report: { measure: 'monitoring' },
  'report-delivered': { measure: 'monitoring' },
  incident: { measure: 'monitoring' },
  overlap: { why: 'The daily review does not count overlaps between leads yet.' },
  merged: { why: 'The daily review does not count merges yet.' },
  'merge-refused': { why: 'The daily review does not count refused merges yet.' },
  'behind-main': { why: 'The daily review does not count leads left behind main yet.' }
}

export function countDay(day: string, logs: DayLogs, now: number): DayCounts {
  const w = windowOf(day, now)
  const events = parse<ReviewEvent & { at?: string }>(logs.events ?? '')
    .map((e) => ({ ...e, t: Date.parse(e.at ?? '') }) as Event)
    .filter((e) => e.t <= now)
    .sort((a, b) => a.t - b.t)
  const noEvents = logs.events === null
    ? na('EVENTS-UNREADABLE', 'events.jsonl is absent or cannot be read.')
    : events.some((e) => w.has(e.t)) ? null : na('NO-EVENTS', 'no events were recorded in the day.')
  const actions = logs.actions === null ? null : parse<DirectorAction>(logs.actions).filter((a) => typeof a.at === 'number' && a.at <= now).sort((a, b) => a.at - b.at)
  // As the ledger itself reads its file: prompt rows apart, and a call written again counts once.
  const rows = logs.ledger === null ? null : [...new Map(parse<Row & { p?: unknown }>(`${logs.ledgerOld ?? ''}\n${logs.ledger}`).filter((r) => !r.p && typeof r.t === 'number').map((r) => [r.id, r])).values()]
  const noTasks = logs.tasks === null ? na('TASKS-UNREADABLE', 'tasks.jsonl is absent or cannot be read.') : null
  const log = parse<TaskLog>(logs.tasks ?? '')
  const tasks = noTasks ? [] : dayTasks(log, w, now)
  const figures = tasks.map((t) => taskTokens(t, log, rows, now))
  const today = actions?.filter((a) => w.has(a.at))
  return {
    day,
    eventsFrom: events.length ? iso(events[0].t) : (noEvents ?? na('NO-EVENTS', 'no events are recorded.')),
    tokens: noTasks ?? dayTokens(figures, logs.ledger),
    // Lead-state lines have their own n/a: other events can be there without them.
    idle: logs.events === null ? noEvents! : idleTime(events, w),
    helpers: noEvents ?? helperRuns(events, w, now),
    delegation: {
      groups: noTasks ?? groupsOf(tasks, figures, log, actions, logs, w),
      ...dayStops(actions, w),
      actions: today
        ? (Object.fromEntries(KINDS.map((k) => [k, today.filter((a) => a.kind === k).length])) as Record<(typeof KINDS)[number], number>)
        : na('NO-ACTION-LOG', "the Director's action log cannot be read.")
    },
    monitoring: noEvents ?? monitoringOf(events, noTasks ?? tasks, log, actions, w),
    unattended: noEvents ?? unattendedOf(events, w)
  }
}
