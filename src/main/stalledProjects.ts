// A project stalled on nothing: its last task closed, no lead on it, nothing queued, nothing in the inbox saying why,
// and its progress file still lists something. The Director is woken once; if that changes nothing, Jarvis files the
// inbox item itself. Pure: core supplies the facts and the time, and acts.
import { headingCounts, openSections, type Section } from '../shared/leadRecap.ts'
import { clean, redact } from './waiting.ts'

export const LOOK_MS = 15_000
export const WAKE_AFTER_MS = 2 * 60_000
export const FILE_AFTER_MS = 10 * 60_000
export const FRESH_MS = 7 * 24 * 60 * 60_000
export const DONE_MAX = 200
const QUOTED = 6

export interface ProjectFacts {
  project: string
  /** When its latest task closed, ms. */
  closedAt: number
  /** A lead of it has an open task, is working, has background work or is compacting. */
  busy: boolean
  queued: boolean
  openItem: boolean
  /** Its progress file's sections; empty when there is no file or it was not read. */
  sections: Section[]
  /** When that closed task started, ms, when the log says. */
  startedAt?: number
}
export interface StalledWatch { closedAt: number; since: number; wokenAt: number | null }
/** A closed task Jarvis has already filed for, or the user said to leave. `leftAt`: the user's leave, which also covers any task started before it. */
export interface Filed { project: string; closedAt: number; leftAt?: number }
export type StalledAction = { kind: 'wake'; project: string; line: string } | { kind: 'file'; project: string; closedAt: number; summary: string; question: string }

/** The latest task-end of each project (lower-cased name), from the task log's records. */
export function lastClosed(records: Record<string, unknown>[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of records) {
    if (e.kind !== 'task-end' || typeof e.project !== 'string') continue
    const at = Date.parse(String(e.at))
    const key = e.project.toLowerCase()
    if (at > (out.get(key) ?? -Infinity)) out.set(key, at)
  }
  return out
}

/** When each project's latest closed task started (lower-cased name), matched by task id; missing when the log has no start. */
export function closedStarts(records: Record<string, unknown>[]): Map<string, number> {
  const starts = new Map<string, number>()
  for (const e of records) if (e.kind === 'task-start' && typeof e.taskId === 'string') starts.set(e.taskId, Date.parse(String(e.at)))
  const latest = new Map<string, { at: number; startedAt: number | undefined }>()
  for (const e of records) {
    if (e.kind !== 'task-end' || typeof e.project !== 'string') continue
    const at = Date.parse(String(e.at))
    const key = e.project.toLowerCase()
    if (at > (latest.get(key)?.at ?? -Infinity)) latest.set(key, { at, startedAt: typeof e.taskId === 'string' ? starts.get(e.taskId) : undefined })
  }
  const out = new Map<string, number>()
  for (const [k, v] of latest) if (v.startedAt !== undefined && !Number.isNaN(v.startedAt)) out.set(k, v.startedAt)
  return out
}

export function wakeLine(project: string, sections: Section[]): string {
  const listed = headingCounts([...openSections(sections, 'waiting'), ...openSections(sections, 'next')])
  return `Stalled: ${project} has no lead working and its last task is closed; its progress file lists ${listed}. Hand out the buildable work now, or file one inbox item saying what is waiting. Jarvis files it itself in ${FILE_AFTER_MS / 60_000} minutes if neither happens.`
}

export function stalledItem(project: string, sections: Section[]): { summary: string; question: string } {
  const summary = `${project} has stopped and nothing is running.`
  const quoted = openSections(sections, 'waiting')
    .flatMap((s) => s.lines)
    .filter((l) => !/^(\[x\]|~~)/i.test(l))
    .slice(0, QUOTED)
    .map((l) => `- ${clean(redact(l), 200)}`)
  // No line to quote: the waiting sections' kept lines can all be ticked or struck with an open one further down.
  const waiting = openSections(sections, 'waiting')
  const why = quoted.length
    ? `Its progress file says this is waiting (the lead's words):\n${quoted.join('\n')}`
    : `Its progress file still lists${waiting.length ? '' : ' work'}: ${headingCounts([...waiting, ...openSections(sections, 'next')])}.`
  return { summary, question: `${summary}\n${why}\nTo restart it, answer with what to do next, or answer "leave it".` }
}

/** With no start in the log, a leave covers only a task that closed this soon after it (the stop that follows it). */
export const LEAVE_GRACE_MS = 60 * 60_000

/** Whether this leave covers a task: one that started before it (the stop that follows "leave it" closes such a task). */
function leaveCovers(leftAt: number, closedAt: number, startedAt: number | undefined): boolean {
  return startedAt !== undefined ? startedAt <= leftAt : closedAt - leftAt < LEAVE_GRACE_MS
}

/** A closed task still worth looking at: under a week old and not yet filed for or left by the user. Only a task started after a leave makes the project worth chasing again. */
export function chaseable(project: string, closedAt: number, filed: Filed[], now: number, startedAt?: number): boolean {
  const key = project.toLowerCase()
  return (
    now - closedAt < FRESH_MS &&
    !filed.some((d) => d.project.toLowerCase() === key && (d.closedAt === closedAt || (d.leftAt !== undefined && leaveCovers(d.leftAt, closedAt, startedAt))))
  )
}

/** An answer that tells Jarvis to leave the project stopped: "leave it…", or "leave <the project | this project | its name> stopped / alone / be / as it is". */
export function leavesProject(text: string, project: string): boolean {
  const name = project.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  return new RegExp(`^(no[,.]?\\s*)?leave\\s+(it\\b|(the project|this project|${name})\\s+(stopped|alone|be|as it is)\\b)`, 'i').test(text.trim())
}

/** One look. A project that is not stalled now loses its watch, so the wait starts again from nothing. */
export function stepStalled(
  watches: Map<string, StalledWatch>,
  facts: ProjectFacts[],
  filed: Filed[],
  now: number
): { watches: Map<string, StalledWatch>; actions: StalledAction[] } {
  const next = new Map<string, StalledWatch>()
  const actions: StalledAction[] = []
  for (const f of facts) {
    const key = f.project.toLowerCase()
    if (f.busy || f.queued || f.openItem || !chaseable(f.project, f.closedAt, filed, now, f.startedAt)) continue
    if (!openSections(f.sections, 'next').length && !openSections(f.sections, 'waiting').length) continue
    const old = watches.get(key)
    const w = old && old.closedAt === f.closedAt ? { ...old } : { closedAt: f.closedAt, since: now, wokenAt: null }
    if (w.wokenAt === null) {
      if (now - w.since >= WAKE_AFTER_MS) {
        w.wokenAt = now
        actions.push({ kind: 'wake', project: f.project, line: wakeLine(f.project, f.sections) })
      }
    } else if (now - w.wokenAt >= FILE_AFTER_MS) {
      actions.push({ kind: 'file', project: f.project, closedAt: f.closedAt, ...stalledItem(f.project, f.sections) })
      continue
    }
    next.set(key, w)
  }
  return { watches: next, actions }
}
