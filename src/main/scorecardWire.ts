// The small pure pieces that connect the scorecard module to the running app: which words count as the user's request,
// how a thumb finds its task, and the readers for the logs a card is built from. core.ts only calls these.
import { existsSync, readFileSync } from 'node:fs'
import { na, quoteless } from './debrief.ts'
import { findEntry, type Answer, type Card, type Entry, type Na, type Thumb } from './scorecard.ts'
import type { QueuedSend } from './turnOrigin.ts'

const MAX_REQUEST = 2000
const MAX_THUMB_WORDS = 500

export interface UserWords {
  text: string
  at: number
}

/** The user's words clipped to about 2000 characters (a clipped one says so). */
export function clipRequest(text: string): string {
  const t = text.trim()
  return t.length > MAX_REQUEST ? `${t.slice(0, MAX_REQUEST)} [clipped]` : t
}

/**
 * The `request` of a task-start: the user's own latest words when the Director turn that starts the task came from the
 * user, else an n/a line saying why. The turn takes the first `folded` messages still queued for the Director (the
 * turn that is running has not been taken off the queue yet), as takeTurn does; it is the user's if any of them is. An
 * empty queue is a prompt typed over Remote Control: Jarvis never saw those words, so they are n/a.
 */
export function chooseRequest(queue: readonly Pick<QueuedSend, 'origin'>[], last: UserWords | null, now: number, folded = 1): string {
  const taken = queue.slice(0, Math.max(1, folded))
  if (taken.length === 0) return na('PHONE-TURN', 'the turn was typed over Remote Control; Jarvis cannot read those words.')
  if (!taken.some((q) => q.origin !== 'event')) return na('EVENT-TURN', 'the Director started this task on a Jarvis event, not on a message from the user.')
  if (!last || !last.text.trim()) return na('NO-USER-WORDS', 'Jarvis has not seen words from the user since it started.')
  const ago = Math.max(0, Math.round((now - last.at) / 60_000))
  return clipRequest(ago > 30 ? `${last.text} (said ${ago} min earlier)` : last.text)
}

export interface ThumbPlan {
  reply: string
  thumb: Thumb | null
  entry: Entry | null
}

/** A thumb is the user's: a task id or lead name picks the card (latest for a lead); no name means the latest finished task. */
export function planThumb(entries: Entry[] | Na, want: string, up: boolean, words: string, via: Thumb['via'], now: number, looseName = false): ThumbPlan {
  const none = (reply: string): ThumbPlan => ({ reply, thumb: null, entry: null })
  if (typeof entries === 'string') return none(entries)
  let name = want.trim()
  // Spoken "thumbs up, nice work": the first word was not a name, so it is part of the words.
  if (looseName && name && !findEntry(entries, name)) {
    words = `${name} ${words}`
    name = ''
  }
  const entry = name ? findEntry(entries, name) : [...entries].sort((a, b) => b.card.endedAt - a.card.endedAt)[0] ?? null
  if (!entry) return none(name ? `There is no finished task called "${quoteless(name, 60)}".` : 'There is no finished task yet.')
  const w = words.trim().slice(0, MAX_THUMB_WORDS)
  const thumb: Thumb = { taskId: entry.card.taskId, at: now, up, words: w || null, via }
  return { reply: `Thumbs ${up ? 'up' : 'down'} noted for ${quoteless(entry.card.lead, 40)}'s task ${quoteless(entry.card.taskId, 80)}.`, thumb, entry }
}

/** A log's text: '' when there is no file, null when it is there and cannot be read. */
export function readLog(file: string): string | null {
  if (!existsSync(file)) return ''
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

const AFTER_MS = 12 * 3_600_000
const MAX_AFTER_LINES = 5
const MAX_AFTER_CHARS = 500

/**
 * What the user said in the 12 hours after a task ended, from messages.jsonl: their own lines (not data replies) sent to
 * that lead or tagged with its project, at most 5, each clipped to about 500 characters. Evidence for the daily judge;
 * an unreadable log gives none.
 */
export function wordsAfter(messages: string | null, card: Pick<Card, 'lead' | 'project' | 'endedAt'>): string[] {
  if (!messages) return []
  const out: string[] = []
  for (const l of messages.split('\n')) {
    if (out.length >= MAX_AFTER_LINES) break
    if (!l.trim()) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(l) as Record<string, unknown>
    } catch {
      continue
    }
    if (!o || o.from !== 'user' || o.data === true || typeof o.text !== 'string' || typeof o.at !== 'string') continue
    const t = Date.parse(o.at)
    if (!(t > card.endedAt && t - card.endedAt <= AFTER_MS)) continue
    if (o.to !== card.lead && (card.project === null || o.project !== card.project)) continue
    const text = o.text.trim()
    if (text) out.push(text.length > MAX_AFTER_CHARS ? `${text.slice(0, MAX_AFTER_CHARS)} [clipped]` : text)
  }
  return out
}

/** answers.jsonl; null when unreadable. Lines that are not an answer are dropped. */
export function parseAnswers(text: string | null): Answer[] | null {
  if (text === null) return null
  const out: Answer[] = []
  for (const l of text.split('\n')) {
    if (!l.trim()) continue
    try {
      const o = JSON.parse(l) as Record<string, unknown>
      if (o && typeof o.at === 'string' && typeof o.lead === 'string') out.push({ at: o.at, lead: o.lead, question: String(o.question ?? ''), answer: String(o.answer ?? '') })
    } catch {
      /* a torn line */
    }
  }
  return out
}
