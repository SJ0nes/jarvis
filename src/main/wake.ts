// Wake-ups: the Director never polls. Lead events queue here and are typed into the running Director as one short
// message once it is free; a burst of events becomes one message. A tiny keep-warm message during the user's active hours
// keeps the prompt cache alive, since a wake after about an hour idle re-writes the whole context (Phase 1).
import type { PaneStatus } from '../shared/types'
import { mergeFacts, type EventFacts } from './turnOrigin.ts'

export interface WakeDeps {
  /** `urgent`: some line in the batch may interrupt a held spoken reply. `facts`: what the batch's lines carry. */
  send(text: string, urgent?: boolean, facts?: EventFacts): Promise<boolean>
  directorStatus(): PaneStatus | null
  /** True once the Director's last turn ended, even while background tasks keep it 'working'. */
  directorTurnEnded?: () => boolean
  now?: () => number
  /** Local hour of a timestamp, for the active-hours window. */
  hour?: (t: number) => number
}

export interface WakeOptions {
  /** Wait this long after the last event before sending, so a burst goes as one message. */
  settleMs?: number
  keepWarmMs?: number
  /** Keep-warm only between these local hours (start inclusive, end exclusive). */
  activeHours?: [number, number]
  /** Keep-warm only while this holds (e.g. the Director only while leads run). */
  keepWarmIf?: () => boolean
}

export const KEEP_WARM_TEXT = '[Jarvis keep-warm] Nothing new. Reply with OK only.'

/** The Director can take a message: idle or done, or working only on background tasks after its turn ended. */
export function directorFree(s: { status: string | null; turnEnded?: boolean }): boolean {
  return s.status === 'idle' || s.status === 'done' || (s.status === 'working' && s.turnEnded === true)
}

export function createWaker(deps: WakeDeps, o: WakeOptions = {}) {
  const now = deps.now ?? Date.now
  const hour = deps.hour ?? ((t: number) => new Date(t).getHours())
  const settle = o.settleMs ?? 3000
  const keepWarm = o.keepWarmMs ?? 50 * 60_000
  const [from, to] = o.activeHours ?? [8, 23]
  const queue: { line: string; facts?: EventFacts; passive: boolean }[] = []
  const urgentLines = new Set<string>()
  let lastEvent = 0
  let lastSent = now()
  let sending = false

  const free = (): boolean => {
    return directorFree({ status: deps.directorStatus(), turnEnded: deps.directorTurnEnded?.() })
  }

  async function deliver(text: string, urgent = false, facts?: EventFacts): Promise<boolean> {
    sending = true
    try {
      const ok = await deps.send(text, urgent, facts)
      if (ok) lastSent = now()
      return ok
    } finally {
      sending = false
    }
  }

  return {
    /** Queues one event line for the Director. A passive one needs no action: it never wakes, and goes with the next that does. */
    event(line: string, urgent = false, facts?: EventFacts, passive = false): void {
      const l = line.replace(/\s+/g, ' ').trim()
      queue.push({ line: l, facts, passive })
      if (urgent) urgentLines.add(l)
      if (!passive) lastEvent = now()
    },
    /** Called on a timer (about once a second). Returns what was sent, for logging. */
    async tick(): Promise<string | null> {
      if (sending || !free()) return null
      const t = now()
      const waiting = queue.some((e) => !e.passive)
      if (waiting && t - lastEvent >= settle) {
        const all = queue.splice(0, queue.length)
        const active = all.filter((e) => !e.passive)
        const asked = !!mergeFacts(active.map((e) => e.facts))?.tellWhenDone
        // A "tell me when done" reply goes out only if nothing else is merged into it: the passive lines wait.
        const batch = asked ? active : all
        const kept = asked ? all.filter((e) => e.passive) : []
        queue.push(...kept)
        const lines = batch.map((e) => e.line)
        const text = `[Jarvis events] ${lines.join(' | ')}`
        const urgent = lines.some((l) => urgentLines.has(l))
        // Only a line that wakes can ask for the user to be told.
        const facts = mergeFacts(batch.map((e) => e.facts))
        if (facts) facts.tellWhenDone = asked
        if (await deliver(text, urgent, facts)) {
          for (const l of lines) urgentLines.delete(l)
          return text
        }
        queue.splice(0, kept.length, ...all)
        return null
      }
      const h = hour(t)
      if (!waiting && t - lastSent >= keepWarm && h >= from && h < to && (o.keepWarmIf?.() ?? true)) return (await deliver(KEEP_WARM_TEXT)) ? KEEP_WARM_TEXT : null
      return null
    },
    /** Something else talked to the Director (the user typed), which also warms the cache. */
    noteSent(): void {
      lastSent = now()
    },
    /** The lines still queued, as `event()` normalised them. */
    pending: (): string[] => queue.map((e) => e.line)
  }
}

/** One lead status change as an event line, or null when the Director need not hear about it. */
export function leadEvent(name: string, id: string, status: PaneStatus, message?: string): string | null {
  if (status === 'needs') return `${name} (${id}) is waiting: ${message ?? 'needs an answer'}. Read its progress or last reply, answer if it is routine, else ask_user.`
  return null
}

/**
 * Where news about a lead goes while the user may be on a topic: straight to the Director, to the Director marked
 * quiet (act without speaking), or held for the user to hear later. News from a task the user asked to hear about
 * (`asked`) is never quiet or held: it is 'deliver', sent marked as asked for so the Director gives the findings.
 */
export function routeNews(topic: string | null, project: string | null, kind: 'info' | 'act' | 'urgent', asked = false): 'pass' | 'quiet' | 'hold' | 'deliver' {
  if (!topic || kind === 'urgent' || (project && project === topic)) return 'pass'
  if (asked) return 'deliver'
  return kind === 'act' ? 'quiet' : 'hold'
}

/**
 * The one line Jarvis itself says when a lead's task ends, or null when nothing is to be said. It is for a project
 * the user is not on (on the topic, the Director already says it). `outcome` comes from close_task; the other form is
 * the session ending, said only for a task still open that nothing else reports (`news` is exitNews's kind). Not used
 * for a tell_when_done task: the Director gives the user its findings instead.
 */
export function finishedLine(o: {
  project: string
  topic: string | null
  end: { outcome: string } | { taskOpen: boolean; news: 'info' | 'act' | 'urgent' | null; failReason?: string }
}): string | null {
  if (o.project === o.topic) return null
  const e = o.end
  let what: string
  if ('outcome' in e) {
    if (e.outcome !== 'done' && e.outcome !== 'failed') return null
    what = e.outcome === 'done' ? `The ${o.project} lead has finished` : `The ${o.project} lead's task failed`
  } else {
    if (!e.taskOpen || e.news === 'urgent' || e.failReason === 'trust') return null
    what = `The ${o.project} lead has ended`
  }
  return `${what}.`
}

/** The topic as a mapped project, or null: a free subject is only a label, so it holds and silences nothing. */
export function projectTopic(topic: string | null, names: string[]): string | null {
  const low = topic?.trim().toLowerCase()
  return names.find((n) => n.toLowerCase() === low) ?? null
}

/** "Jarvis, ...", "thanks Jarvis" and "..., Jarvis" speak to Jarvis; they do not name its project. */
const GREETING = '(?:hey|hi|hello|ok|okay|thanks|thank you|cheers|(?:good )?(?:morning|afternoon|evening)|good ?night)'
const ADDRESS = new RegExp(String.raw`^\W*(?:${GREETING}\W+jarvis\b|jarvis(?=\s*(?:[,:;!?]|\.(?:\s|$)|$)))`, 'i')
const SIGN_OFF = new RegExp(String.raw`(?:,|\b${GREETING}\b)\s*,?\s*jarvis\W*$`, 'i')

/** What a message is about: the one mapped project it names, else the topic. */
export function messageTag(text: string, names: string[], topic: string | null): string | null {
  const named = (t: string): string[] => names.filter((n) => new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(t))
  const said = text.replace(ADDRESS, '').replace(SIGN_OFF, '')
  let found = named(said)
  // Voice text often drops the comma: with another project named too, a leading "Jarvis" was the address.
  if (found.length > 1) found = named(said.replace(/^\W*jarvis\b/i, ''))
  return found.length === 1 ? found[0] : topic
}

/** A topic lapses when nothing has touched it (the user's messages, set_topic, Converse) for `ms`. */
export function createTopicClock(now: () => number = Date.now, ms = 10 * 60_000) {
  let last = now()
  return {
    touch(): void {
      last = now()
    },
    lapsed: (): boolean => now() - last >= ms
  }
}
