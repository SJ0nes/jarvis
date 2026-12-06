// What the run agreement says to the Director.
import { fmtTokens, ratioSpread, type Sample } from './calibration.ts'
import { eventsFile, logEvent, type UnjoinedEvent } from './events.ts'
import { forecast, type Forecast, type ForecastInput, type Usage } from './forecast.ts'
import { duration, preLeave, shortfallText, type Decision, type PreLeave, type Sleep } from './preLeave.ts'
import { budgetLine, paceLine, readRun, saveRun, type RunProject, type RunTask } from './run.ts'
import { weekPace } from './weekPace.ts'
import { ADDED_LABEL } from './worthwhile.ts'

/** What a forecast needs beyond the agreement itself. */
export interface ForecastData {
  now: number
  samples: Sample[]
  usage: Usage
}

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim()

function taskLine(t: RunTask, n: number): string {
  const after = t.after.length ? `after ${t.after.map(flat).join(', ')}` : 'after nothing'
  const needs = t.needs ? `; needs ${flat(t.needs)}` : ''
  const said = (s = ''): string => flat(s)
  const approver = t.approvedBy === 'director' ? `${ADDED_LABEL}; kind: ${said(t.kind)}; reason: ${said(t.reason)}; benefit: ${said(t.benefit)}; serves: ${said(t.serves)}; finish test: ${said(t.finishTest)}` : 'approved by user'
  return `  ${n}. [${flat(t.id)}] ${flat(t.title)}: ${t.minutes} min, ${fmtTokens(t.tokens)} tokens; ${after}; ${approver}${needs}`
}

/** What the Director added to each project, and its share of that project's plan tokens. */
function addedText(projects: RunProject[]): string {
  const lines = projects.flatMap((p) => {
    const added = p.tasks.filter((t) => t.approvedBy === 'director')
    if (!added.length) return []
    const sum = (tasks: RunTask[]): number => tasks.reduce((total, t) => total + t.tokens, 0)
    const share = Math.round((sum(added) / sum(p.tasks.filter((t) => t.approvedBy === 'user'))) * 1000) / 10
    return [`- ${flat(p.project)}, ${ADDED_LABEL}: ${added.map((t) => flat(t.title)).join('; ')} (${share}% of its plan tokens)`]
  })
  return lines.map((l) => `\n${l}`).join('')
}

function block(p: RunProject): string {
  const list = (label: string, entries: string[]): string[] => (entries.length ? [`  ${label}:`, ...entries.map((e) => `  - ${e}`)] : [`  ${label}: none`])
  return [
    `${p.priority}. ${flat(p.project)}`,
    `  Goal: ${flat(p.goal)}`,
    ...list('Limits', p.limits.map(flat)),
    ...list('Worthwhile extra work', p.worthwhile.map(flat)),
    ...list('Decided up front', p.decisions.map((d) => `${flat(d.question)} -> ${flat(d.answer)}`)),
    ...(p.tasks.length ? ['  Tasks:', ...p.tasks.map((t, i) => taskLine(t, i + 1))] : ['  Tasks: none'])
  ].join('\n')
}

const gained = (g: number | string): string => (typeof g === 'number' ? duration(g) : g)

function decisionLine(d: Decision, n: number): string {
  return `  ${n}. ${flat(d.project)} task ${d.task} (${flat(d.title)}) needs ${flat(d.needs)}: adds ${gained(d.adds)}, alone ${gained(d.alone)}`
}

function sleepLine(sleep: Sleep): string {
  if (typeof sleep === 'string') return `Sleep setting: ${sleep}`
  const timer = (seconds: number): string => (seconds ? `after ${duration(seconds / 60)} idle` : 'never')
  return `The PC sleeps: on mains ${timer(sleep.ac)}; on battery ${timer(sleep.dc)}.`
}

function preLeaveText(r: PreLeave, sleep: Sleep): string {
  const short = typeof r.shortfall === 'string' ? r.shortfall : r.shortfall ? shortfallText(r.shortfall) : 'none'
  const decisions = r.decisions.length
    ? ['Open up-front decisions, in order ("adds" is on top of those listed above it, "alone" is answering only that one); the user chooses which to answer:', ...r.decisions.map((d, i) => decisionLine(d, i + 1))]
    : ['Open up-front decisions: none open.']
  return [r.line, `Forecast: ${r.forecast}`, `Shortfall: ${short}`, ...decisions, sleepLine(sleep), ...r.notes.map((n) => `Note: ${n}`)].join('\n')
}

/** A forecast as the review keeps it: figures and where the first stop is, never a title or what it needs. */
function forecastEvent(via: 'forecast' | 'pre-leave', f: Forecast): UnjoinedEvent {
  const n = f.numbers
  if (!n) return { kind: 'forecast', via, low: null, high: null, sure: null, firstStop: null, why: f.line }
  const s = n.firstStop
  return {
    kind: 'forecast', via, low: n.low, high: n.high,
    sure: typeof n.sure === 'number' ? n.sure : null,
    ...(typeof n.sure === 'string' ? { sureWhy: n.sure } : {}),
    firstStop: s && { kind: s.kind, at: new Date(s.at).toISOString(), ...(s.kind === 'needs' ? { project: s.project, task: s.task } : {}) }
  }
}

export function createRunTools(dataDir: string, projectNames: () => string[], mapName: (name: string) => string | undefined, forecastData: () => ForecastData, sleepSetting: () => Promise<Sleep>) {
  const events = eventsFile(dataDir)
  /** The saved agreement as a forecast takes it, or why there is none. */
  function forecastInput(): ForecastInput | string {
    const run = readRun(dataDir)
    if (typeof run === 'string') return run
    if (!run) return 'No run agreement is saved.'
    const { now, samples, usage } = forecastData()
    return { now, projects: run.projects, minutes: ratioSpread(samples, 'minutes'), tokenRatio: ratioSpread(samples, 'tokens')?.median ?? null, usage }
  }

  /** The pace line for a run: the hold's state and, with the week reading from forecastData, where the week stands. */
  function pace(weeklyPace: boolean | undefined): string {
    if (weeklyPace === false) return paceLine(weeklyPace)
    const { now, usage } = forecastData()
    return paceLine(weeklyPace, weekPace(usage.weekPct === null ? null : { usedPct: usage.weekPct, resetsAt: usage.weekResets }, now))
  }

  return {
    save(projects: RunProject[], dailyTokens?: number, weeklyPace?: boolean): string {
      const mapped: RunProject[] = []
      for (const p of projects) {
        const project = mapName(p.project)
        if (!project) return `Not saved: no project named ${p.project}. Projects: ${projectNames().join(', ') || 'none'}.`
        mapped.push({ ...p, project })
      }
      const old = readRun(dataDir)
      const r = saveRun(dataDir, mapped, dailyTokens, weeklyPace)
      if ('refused' in r) return `Not saved: ${r.refused}`
      // With an old agreement that cannot be read, what is new is not known, so nothing is recorded.
      if (typeof old !== 'string') {
        const key = (project: string, task: string): string => JSON.stringify([project.toLowerCase(), task])
        const had = new Set(old?.projects.flatMap((p) => p.tasks.map((t) => key(p.project, t.id))))
        for (const p of r.projects) {
          for (const t of p.tasks) {
            if (t.approvedBy === 'director' && !had.has(key(p.project, t.id))) logEvent(events, { kind: 'added-task', project: p.project, task: t.id })
          }
        }
      }
      return `Saved the run agreement, in priority order: ${r.projects.map((p) => p.project).join(', ')}. Nothing was started. ${budgetLine(r.dailyTokens)} ${pace(r.weeklyPace)}${addedText(r.projects)}`
    },

    show(): string {
      const run = readRun(dataDir)
      if (typeof run === 'string') return run
      if (!run) return 'No run agreement is saved.'
      return [`Run agreement saved ${run.savedAt}.`, budgetLine(run.dailyTokens), pace(run.weeklyPace), ...run.projects.map(block)].join('\n')
    },

    forecast(): string {
      const input = forecastInput()
      if (typeof input === 'string') return input
      const f = forecast(input)
      logEvent(events, forecastEvent('forecast', f))
      return [f.line, ...f.notes.map((n) => `Note: ${n}`)].join('\n')
    },

    async preLeave(hours: number): Promise<string> {
      const sleep = await sleepSetting()
      const input = forecastInput()
      if (typeof input === 'string') return input
      const r = preLeave({ hours, input, sleep })
      if ('refused' in r) return r.refused
      logEvent(events, forecastEvent('pre-leave', forecast(input)))
      return preLeaveText(r, sleep)
    }
  }
}
