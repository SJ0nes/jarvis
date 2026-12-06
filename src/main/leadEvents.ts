// What core.ts writes for the daily review about a lead: which state it is in, what became of each goal, its helpers,
// its approvals and its incidents. Only recording.
import { readFileSync } from 'node:fs'
import { logEvent, type Joined, type LeadStateName } from './events.ts'
import { clean } from './idleWhy.ts'

export type StateFacts = {
  exited: boolean
  /** A turn is running: working, and Claude Code has not ended it. */
  inTurn: boolean
  guard: boolean
  openQuestion: boolean
  /** Claude Code reports the lead waiting on a prompt. */
  needs: boolean
  /** Helpers or background commands still running. */
  helpers: boolean
  /** The first prompt has not gone in yet. */
  starting: boolean
  compacting: boolean
  hasTask: boolean
  paused: boolean
  goalPending: boolean
}

export function reviewState(f: StateFacts): { state: LeadStateName; why: string } {
  const is = (state: LeadStateName, why = ''): { state: LeadStateName; why: string } => ({ state, why })
  if (f.exited) return is('exited')
  if (f.inTurn) return is('working')
  if (f.guard) return is('waiting-guard')
  if (f.openQuestion || f.needs) return is('waiting-user')
  if (f.helpers) return is('waiting-helper')
  if (f.starting) return is('idle', 'starting')
  if (f.compacting) return is('idle', 'waiting for compaction')
  if (!f.hasTask) return is('idle', 'finished')
  if (f.paused) return is('idle', 'paused (over budget)')
  return is('idle', f.goalPending ? 'goal not picked up' : 'task open')
}

/**
 * One idle-runnable line per stretch, written when it ends. `runnable` null (the run cannot be read) changes nothing.
 * A stretch still open when the app quits is not written.
 */
export function idleRunnableLog(file: string): (joined: Joined, idle: boolean, runnable: () => boolean | null, now?: number) => void {
  const open = new Map<string, { joined: Joined; from: number }>()
  return (joined, idle, runnable, now = Date.now()) => {
    const was = open.get(joined.lead)
    const ready = idle ? runnable() : false
    if (idle && ready === null) return
    if (idle && ready) {
      if (!was) open.set(joined.lead, { joined, from: now })
      return
    }
    if (!was) return
    open.delete(joined.lead)
    logEvent(file, { ...was.joined, kind: 'idle-runnable', from: new Date(was.from).toISOString(), minutes: Math.round((now - was.from) / 6000) / 10, ended: idle ? 'no-runnable-work' : 'lead-active' })
  }
}

export interface GoalLog {
  /** The goal was typed into the session. */
  sent(): void
  /** It will never go in, or is reported undelivered. Written once. */
  gaveUp(why: string): void
  /** The lead or task is going: only a goal not typed yet is lost. */
  drop(why: string): void
  /** How long it has been queued; null once sent or given up. */
  waitingMs(now: number): number | null
  /** The wait has been reported. */
  told: boolean
  /** Called when it is sent or given up. */
  onSettled?: () => void
}

/** How long a helper may run before it is overdue. */
export const HELPER_RUN_LIMIT_MIN = 60

/** How long a helper may write nothing before it is taken as quiet for good; a long command is often silent for less. */
export const HELPER_QUIET_LIMIT_MIN = 20

export type HelperSeen = { id: string; model: string; status: 'working' | 'done' | 'quiet'; startedAt: string | null; changedAt: number }

/** A helper's place: running, written off as quiet (it may yet come back), or finished with. */
type Helper = { joined: Joined; at: 'open' | 'quiet' | 'closed' }

/**
 * helper-start once per helper, and helper-end when it finishes, has been quiet for the limit, or its lead ends. One
 * ended as quiet that writes again is open again, so it still gets its `done`.
 */
export function helperLog(file: string): {
  look(joined: Joined, helpers: HelperSeen[], now?: number): void
  /** Whether any of the lead's helpers could still change. */
  open(lead: string): boolean
  over(lead: string): void
} {
  const leads = new Map<string, Map<string, Helper>>()
  const end = (helper: string, h: Helper, why: 'done' | 'quiet' | 'lead-ended'): void => {
    h.at = why === 'quiet' ? 'quiet' : 'closed'
    logEvent(file, { ...h.joined, kind: 'helper-end', helper, why })
  }
  return {
    look: (joined, helpers, now = Date.now()) => {
      const seen = leads.get(joined.lead) ?? new Map<string, Helper>()
      leads.set(joined.lead, seen)
      for (const x of helpers) {
        let h = seen.get(x.id)
        if (!h) {
          // No start time yet (nothing in its transcript): look again next time.
          const started = Date.parse(x.startedAt ?? '')
          if (Number.isNaN(started)) continue
          h = { joined, at: 'open' }
          seen.set(x.id, h)
          logEvent(file, { ...joined, kind: 'helper-start', helper: x.id, model: x.model, due: new Date(started + HELPER_RUN_LIMIT_MIN * 60_000).toISOString() })
        }
        if (h.at === 'closed') continue
        if (x.status === 'done') end(x.id, h, 'done')
        else if (x.status === 'working') h.at = 'open'
        else if (h.at === 'open' && now - x.changedAt >= HELPER_QUIET_LIMIT_MIN * 60_000) end(x.id, h, 'quiet')
      }
    },
    open: (lead) => [...(leads.get(lead)?.values() ?? [])].some((h) => h.at !== 'closed'),
    over: (lead) => {
      for (const [id, h] of leads.get(lead) ?? []) {
        if (h.at === 'open') end(id, h, 'lead-ended')
        h.at = 'closed'
      }
    }
  }
}

export interface ApprovalLog {
  asked(item: string, joined: Joined, keys: string[]): void
  decided(item: string, joined: Joined, keys: string[], yes: boolean): void
  /**
   * A yes put these keys in the approvals file: watch for the guard taking them. `notUsed` says why the lead that asked
   * cannot use them as things stand; that is written once, and they are watched all the same.
   */
  written(item: string, joined: Joined, keys: string[], notUsed?: string): void
  unusable(item: string, joined: Joined, keys: string[], why: string): void
  /** A watched key gone from the file was used: only the guard removes one. */
  check(): void
  /**
   * The lead or its task is over: what it has not used by now is reported not used, once per key. The key stays in the
   * file and the guard would still take it, so it is watched on and a later use is still written.
   */
  over(lead: string, why: string): void
}

export function approvalLog(file: string, approvalsFile: string): ApprovalLog {
  // `copies` is how often the key is in the file: approved twice, it is there twice, and one use leaves one.
  const watched = new Map<string, { item: string; joined: Joined; copies: number; told?: boolean }>()
  const unusable: ApprovalLog['unusable'] = (item, joined, keys, why) => logEvent(file, { ...joined, kind: 'approval-unusable', item, keys, why })
  const approved = (): unknown[] | null => {
    try {
      const list: unknown = JSON.parse(readFileSync(approvalsFile, 'utf8'))
      return Array.isArray(list) ? list : null
    } catch {
      return null // missing or half written: look again
    }
  }
  const copiesOf = (list: unknown[], key: string): number => list.filter((k) => k === key).length
  const check = (): void => {
    if (!watched.size) return
    const list = approved()
    if (!list) return
    for (const [key, w] of watched) {
      const left = copiesOf(list, key)
      for (let n = left; n < w.copies; n++) logEvent(file, { ...w.joined, kind: 'approval-used', item: w.item, key })
      w.copies = left
      if (!left) watched.delete(key)
    }
  }
  return {
    asked: (item, joined, keys) => logEvent(file, { ...joined, kind: 'approval-asked', item, keys }),
    decided: (item, joined, keys, yes) => logEvent(file, { ...joined, kind: 'approval-decided', item, keys, yes }),
    written: (item, joined, keys, notUsed) => {
      const list = approved() ?? []
      for (const key of keys) watched.set(key, { item, joined, copies: copiesOf(list, key) || 1, told: !!notUsed })
      if (notUsed) unusable(item, joined, keys, `not used: ${notUsed}`)
    },
    unusable,
    check,
    over: (lead, why) => {
      check()
      for (const [key, w] of watched) {
        if (w.joined.lead !== lead || w.told) continue
        w.told = true
        unusable(w.item, w.joined, [key], `not used: ${why}`)
      }
    }
  }
}

export const INCIDENT_MAX = 300

/** The lines under a progress note's "## Incident" heading. Lead-written text: data, only ever stored. */
export function incidentLines(note: string): string[] {
  const out: string[] = []
  let inside = false
  for (const line of note.split('\n')) {
    if (/^#{1,6}\s/.test(line)) inside = /^##\s+incidents?\s*:?\s*$/i.test(line.trim())
    else if (inside) {
      const text = clean(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''), INCIDENT_MAX)
      if (text && !/^\(?(?:none|nothing)\)?[.!]?$/i.test(text)) out.push(text)
    }
  }
  return out
}

export function logIncident(file: string, joined: Joined, by: 'lead' | 'director', text: string): void {
  logEvent(file, { ...joined, kind: 'incident', by, text: clean(text, INCIDENT_MAX) })
}

/**
 * Records a note's incident lines not yet recorded for its project. The events file is the memory across restarts: it is
 * read once, at the first incident line, and what it held is kept from then on.
 */
export function incidentLog(file: string): (joined: Joined, note: string) => void {
  let had: Set<string> | undefined
  const keyOf = (project: string | undefined, text: string): string => JSON.stringify([project, text])
  /** Undefined when the file is there but cannot be read just now (a Windows lock): nothing is known, so try later. */
  const load = (): Set<string> | undefined => {
    const out = new Set<string>()
    let past = ''
    try {
      past = readFileSync(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    for (const raw of past.split('\n')) {
      try {
        const e = JSON.parse(raw) as { kind?: string; by?: string; project?: string; text?: string }
        if (e.kind === 'incident' && e.by === 'lead' && e.text) out.add(keyOf(e.project, e.text))
      } catch {
        /* a blank or broken line */
      }
    }
    return out
  }
  return (joined, note) => {
    const lines = incidentLines(note)
    if (!lines.length) return
    had ??= load()
    if (!had) return
    for (const text of lines) {
      // `clean` is applied again by logIncident and changes nothing the second time, so the stored text matches.
      const key = keyOf(joined.project, text)
      if (had.has(key)) continue
      had.add(key)
      logIncident(file, joined, 'lead', text)
    }
  }
}

/** Writes goal-queued at once, then what becomes of the goal. */
export function goalLog(file: string, joined: Joined, via: 'start' | 'retask'): GoalLog {
  let sent = false
  let over = false
  const queuedAt = Date.now()
  logEvent(file, { ...joined, kind: 'goal-queued', via })
  const gaveUp = (why: string): void => {
    if (over) return
    over = true
    logEvent(file, { ...joined, kind: 'goal-gave-up', via, why })
    log.onSettled?.()
  }
  const log: GoalLog = {
    sent: () => {
      if (sent || over) return
      sent = true
      logEvent(file, { ...joined, kind: 'goal-sent', via })
      log.onSettled?.()
    },
    gaveUp,
    drop: (why) => {
      if (!sent) gaveUp(why)
    },
    waitingMs: (now) => (sent || over ? null : now - queuedAt),
    told: false
  }
  return log
}
