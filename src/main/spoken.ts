// Spoken questions: what is filed from a Jarvis reply, when, and how it is matched against what is already open.
import { isSkip } from '../shared/skipWords.ts'

const sentences =(t: string): string[] => t.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean)
const QUESTION_MAX = 400
const CONTEXT_MAX = 1500

/** Keeps the end of a paragraph (where the ask is) within max chars, dropping whole sentences from the front. */
function trimToSentences(paragraph: string, max: number): string {
  const ss = sentences(paragraph)
  while (ss.length > 1 && ss.join(' ').length > max) ss.shift()
  const out = ss.join(' ')
  return out.length <= max ? out : `…${out.slice(out.length - max + 1).trimStart()}`
}

/**
 * The question to file from a reply, or null when it asks nothing. `question` is the whole paragraph holding the last
 * sentence that ends in "?" (so "it" still has its referent), trimmed at a sentence boundary; `context` is the whole reply.
 */
export function spokenQuestion(reply: string): { question: string; context: string } | null {
  const paragraphs = reply.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const ask = sentences(paragraphs[i]!).filter((s) => s.endsWith('?')).at(-1)
    if (!ask) continue
    if (ask.length < 25) return null
    const whole = reply.trim()
    return { question: trimToSentences(paragraphs[i]!, QUESTION_MAX), context: whole.length <= CONTEXT_MAX ? whole : `${whole.slice(0, CONTEXT_MAX - 1).trimEnd()}…` }
  }
  return null
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z]{4,}/g) ?? [])
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Two questions that are the same one reworded: one contains the other, or their longer words mostly overlap. */
export function similar(a: string, b: string): boolean {
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  if (x.includes(y) || y.includes(x)) return true
  const wa = words(a)
  const wb = words(b)
  if (!wa.size || !wb.size) return false
  let both = 0
  for (const w of wa) if (wb.has(w)) both++
  return both / (wa.size + wb.size - both) >= 0.5
}

export interface SpokenItem { project: string; question: string; context: string }
export const SPOKEN_HOLD_MS = 120_000

/**
 * A spoken question is held for its session and filed only if the user says nothing to that session for two minutes;
 * if he does, he answered it in conversation and it is recorded as answered instead. A newer one replaces the held one.
 */
export function createSpokenFiler(o: {
  fileItem: (item: SpokenItem, session: string) => void
  recordAnswered: (item: SpokenItem, answer: string) => void
  /** After a held question is recorded as answered (the caller clears matching open items). */
  answered?: (item: SpokenItem) => void
  now: () => number
  holdMs?: number
}) {
  const hold = o.holdMs ?? SPOKEN_HOLD_MS
  const pending = new Map<string, { item: SpokenItem; at: number }>()
  return {
    asked(session: string, item: SpokenItem): void {
      const old = pending.get(session)
      // A different question must not swallow the one before it: that one is filed now.
      if (old && !similar(old.item.question, item.question)) o.fileItem(old.item, session)
      pending.set(session, { item, at: o.now() })
    },
    userSpoke(session: string, text: string): void {
      const p = pending.get(session)
      // "next" or "later" answers nothing: the question stays held.
      if (!p || isSkip(text)) return
      pending.delete(session)
      o.recordAnswered(p.item, text.slice(0, 300))
      o.answered?.(p.item)
    },
    tick(now: number = o.now()): void {
      for (const [session, p] of [...pending]) {
        if (now - p.at < hold) continue
        pending.delete(session)
        o.fileItem(p.item, session)
      }
    },
    /** Files every held item now (the app is closing). */
    flush(): void {
      for (const [session, p] of [...pending]) {
        pending.delete(session)
        o.fileItem(p.item, session)
      }
    },
    has: (session: string): boolean => pending.has(session)
  }
}
