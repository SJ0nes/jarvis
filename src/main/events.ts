// The events the daily review counts (improvement protocol, task 1): one JSON line each in events.jsonl in the data
// folder, stamped `at` like the other logs. Those about a lead are joined by lead and taskId; those about a run, the
// to-do list or a forecast have neither. Ids, states, numbers and short reasons only: no message text, no commands.
// Writing one must never break what it records.
import { join } from 'node:path'
import { record } from './checkin.ts'

export const eventsFile = (dataDir: string): string => join(dataDir, 'events.jsonl')

/** Which lead and task an event belongs to; taskId is null when the lead has no open task. */
export type Joined = { lead: string; project: string; taskId: string | null; worktree?: string; branch?: string }

export type LeadStateName = 'working' | 'waiting-helper' | 'waiting-guard' | 'waiting-user' | 'idle' | 'exited'
export type Channel = 'desk' | 'discord' | 'phone' | 'inbox'

/** What put something needing the user's answer in front of them; `session` is a prompt in a session itself. */
export type PromptVia = 'ask' | 'approval' | 'lead-held' | 'spoken' | 'stalled' | 'report' | 'choice' | 'session'

/** A forecast's predicted first stop; `task` is the 1-based place in the project's list. */
export type ForecastStop = { kind: 'needs' | 'five' | 'week'; at: string; project?: string; task?: number }

/** Events with no lead or task of their own. `run` is the run's start time, `task` here an id in the run agreement. */
export type UnjoinedEvent =
  | { kind: 'run-start'; run: string; projects: string[]; tasks: number; dailyTokens: number | null; dailyTokensWhy?: string }
  | { kind: 'run-end'; run: string; minutes: number; done: number; notDone: number; parked: number }
  /** Only while a run is open; the review expects none. */
  | { kind: 'prompt-shown'; run: string; via: PromptVia; item: string | null; lead: string | null; project: string | null }
  | { kind: 'parked'; run: string; project: string }
  /** No source yet: nothing unparks. */
  | { kind: 'unparked'; run: string; project: string }
  | { kind: 'added-task'; project: string; task: string }
  /** No source yet: a run agreement save does not say whether the user or the Director removed a task. */
  | { kind: 'added-task-overturned'; project: string; task: string }
  | { kind: 'todo-added'; todo: string; project: string; source: 'user' | 'director-suggestion'; mode: 'unattended' | 'needs-me' }
  | { kind: 'todo-done'; todo: string; project: string; addedAt: string }
  /** Minutes. A null figure has its reason in `why` (no forecast) or `sureWhy`; a null firstStop with figures is none predicted. */
  | { kind: 'forecast'; via: 'forecast' | 'pre-leave'; low: number | null; high: number | null; sure: number | null; firstStop: ForecastStop | null; why?: string; sureWhy?: string }

export type ReviewEvent = LeadEvent | UnjoinedEvent

export type LeadEvent = Joined &
  (
    /** A stretch in an open run, written when it ends: the lead idle while its project had a run task ready to start. */
    | { kind: 'idle-runnable'; from: string; minutes: number; ended: 'lead-active' | 'no-runnable-work' }
    /** A hung turn in an open run: Escape sent, carry-on typed, or why the Director was told. `minutes` is how long nothing was written. */
    | { kind: 'hung-restart'; run: string; step: 'escape' | 'carry-on' | 'not-taken' | 'hung-again' | 'not-sent'; minutes: number }
    | { kind: 'lead-state'; state: LeadStateName; why: string }
    | { kind: 'goal-queued' | 'goal-sent'; via: 'start' | 'retask' }
    | { kind: 'goal-gave-up'; via: 'start' | 'retask'; why: string }
    | { kind: 'helper-start'; helper: string; model: string; due: string }
    | { kind: 'helper-end'; helper: string; why: 'done' | 'quiet' | 'lead-ended' }
    | { kind: 'approval-asked'; item: string; keys: string[] }
    | { kind: 'approval-decided'; item: string; keys: string[]; yes: boolean }
    | { kind: 'approval-used'; item: string; key: string }
    | { kind: 'approval-unusable'; item: string; keys: string[]; why: string }
    | { kind: 'report'; report: string }
    | { kind: 'report-delivered'; report: string; channel: Channel }
    | { kind: 'incident'; by: 'lead' | 'director'; text: string }
    /** `lead` and `other` are two running leads of one project that have both changed these files. */
    | { kind: 'overlap'; other: string; files: string[] }
    /** The user approved a merge of this lead's branch into main. */
    | { kind: 'merged'; commit: string; removed: boolean }
    | { kind: 'merge-refused'; reason: string }
    /** This lead's branch is `behind` commits behind main after another lead's merge (null: not counted). */
    | { kind: 'behind-main'; behind: number | null }
  )

export function logEvent(file: string, event: ReviewEvent): void {
  try {
    record(file, event)
  } catch {
    /* the review loses one line; the session carries on */
  }
}
