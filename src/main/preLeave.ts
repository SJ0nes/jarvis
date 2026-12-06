// The check before the user leaves: is there at least this long needing nothing from them, and will the PC stay awake?
// Pure: the sleep setting is read elsewhere and passed in.
import { na } from './debrief.ts'
import { forecast, type ForecastInput, type Stop } from './forecast.ts'
import type { Na } from './scorecard.ts'

/** Idle seconds before the PC sleeps, on mains and on battery; 0 is never. */
export type Sleep = { ac: number; dc: number } | Na

export interface Decision {
  project: string
  /** 1-based place in the project's list. */
  task: number
  title: string
  needs: string
  /** Sure minutes gained on top of the decisions listed above this one. */
  adds: number | Na
  /** Sure minutes gained by answering only this one. */
  alone: number | Na
}

export interface PreLeave {
  /** One sentence to be spoken. */
  line: string
  forecast: string
  /** Minutes; 0 when there is none. */
  shortfall: number | Na
  decisions: Decision[]
  notes: string[]
}

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim()
const bare = (s: string): string => flat(s).replace(/\.$/, '')

/** Under an hour in minutes, else hours to one decimal. */
export function duration(minutes: number, round: (n: number) => number = (n) => Math.floor(n + 1e-9)): string {
  const m = round(minutes)
  return m < 60 ? `${m} min` : `${round(minutes / 6) / 10} h`
}

export const shortfallText = (minutes: number): string => duration(minutes, (n) => Math.ceil(n - 1e-9))

export function parsePowercfg(stdout: string): Sleep {
  // The text around the figures is localised; the last two are the current mains and battery settings.
  const found = stdout.match(/0x[0-9a-f]{8}/gi) ?? []
  if (found.length < 2) return na('SLEEP-UNREADABLE', 'powercfg did not give the sleep timers')
  const [ac, dc] = found.slice(-2).map(Number)
  return { ac, dc }
}

/** What to say about the sleep setting when a run starts; null when the PC never sleeps. */
export function sleepWarning(sleep: Sleep): string | null {
  if (typeof sleep === 'string') return `Sleep setting ${bare(sleep)}.`
  const parts: string[] = []
  if (sleep.ac > 0) parts.push(`The PC sleeps after ${duration(sleep.ac / 60)} idle on mains.`)
  if (sleep.dc > 0) parts.push(`Keep the PC plugged in, as on battery it sleeps after ${duration(sleep.dc / 60)} idle.`)
  return parts.length ? parts.join(' ') : null
}

function sureOf(input: ForecastInput): number | Na {
  const f = forecast(input)
  return f.numbers ? f.numbers.sure : f.line
}

const gain = (from: number | Na, to: number | Na): number | Na => (typeof from === 'number' && typeof to === 'number' ? to - from : na('GAIN-UNKNOWN', 'the sure time is n/a'))

/** Every open decision, the one that adds most first; ties by project priority, then place in the list. */
function decisionsIn(input: ForecastInput, base: number | Na): Decision[] {
  const left = [...input.projects]
    .sort((a, b) => a.priority - b.priority)
    .flatMap((p) => p.tasks.flatMap((task, i) => (task.needs ? [{ project: p.project, place: i + 1, task, needs: task.needs }] : [])))
  type Open = (typeof left)[number]
  const sureWithout = (answered: Set<Open['task']>): number | Na =>
    sureOf({ ...input, projects: input.projects.map((p) => ({ ...p, tasks: p.tasks.map((t) => (answered.has(t) ? { ...t, needs: undefined } : t)) })) })
  const alone = new Map(left.map((o) => [o, gain(base, sureWithout(new Set([o.task])))]))
  const answered = new Set<Open['task']>()
  const out: Decision[] = []
  let current = base
  while (left.length) {
    const tried = left.map((o) => {
      const sure = sureWithout(new Set([...answered, o.task]))
      return { o, sure, adds: gain(current, sure) }
    })
    const size = (g: number | Na): number => (typeof g === 'number' ? g : -Infinity)
    const best = tried.reduce((a, b) => (size(b.adds) > size(a.adds) ? b : a))
    const { o } = best
    out.push({ project: o.project, task: o.place, title: o.task.title, needs: o.needs, adds: best.adds, alone: alone.get(o)! })
    answered.add(o.task)
    left.splice(left.indexOf(o), 1)
    current = best.sure
  }
  return out
}

function whyItEnds(stop: Stop | null): string {
  if (!stop) return 'the agreed work runs out'
  if (stop.kind === 'needs') return `first stop is ${flat(stop.project)} task ${stop.task} needing ${bare(stop.needs)}`
  return `first stop is the ${stop.kind === 'five' ? '5-hour' : 'weekly'} usage limit`
}

export function preLeave({ hours, input, sleep }: { hours: number; input: ForecastInput; sleep: Sleep }): PreLeave | { refused: string } {
  if (!Number.isFinite(hours) || hours <= 0 || hours > 168) return { refused: 'Not checked: give the hours as a number above 0 and no more than 168.' }
  const asked = hours * 60
  const f = forecast(input)
  const sure = f.numbers ? f.numbers.sure : f.line
  const shortfall = typeof sure === 'number' ? Math.max(0, asked - sure) : sure
  const short = typeof shortfall === 'number' && shortfall > 0
  const sleeps = typeof sleep !== 'string' && sleep.ac > 0 && sleep.ac < hours * 3600

  const verdict = short || sleeps ? 'No' : typeof sure === 'string' || typeof sleep === 'string' ? 'Cannot say' : 'Yes'
  const parts = [
    typeof sure === 'number' ? `${duration(sure)} sure of the ${duration(asked)} asked${short ? `, ${shortfallText(asked - sure)} short` : ''}` : `sure time ${bare(sure)}`
  ]
  if (short) parts.push(whyItEnds(f.numbers!.firstStop))
  if (typeof sleep === 'string') parts.push(`sleep setting ${bare(sleep)}`)
  else if (sleeps) parts.push(`the PC sleeps after ${duration(sleep.ac / 60)} idle on mains`)
  // Which power source it will be on is not known, so the battery timer is said but does not decide.
  else if (sleep.dc > 0 && sleep.dc < hours * 3600) parts.push(`keep it plugged in, as on battery it sleeps after ${duration(sleep.dc / 60)} idle`)

  return { line: `${verdict}: ${parts.join('; ')}.`, forecast: f.line, shortfall, decisions: decisionsIn(input, sure), notes: f.notes }
}
