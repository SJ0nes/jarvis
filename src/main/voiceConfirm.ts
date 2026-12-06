// Read-back and confirm for spoken changes: a change is held until a clear yes, and anything else (or silence) cancels it.
// No timers here: callers pass a clock and call expire() themselves.
import { normalise, type Outcome } from './voiceCommands.ts'

/** What a change did. `undo`, when given, is itself a Change, so undoing is read back and confirmed too. */
export interface Done { say: string; result: string; undo?: Change; /** The text holds app data: never given to a model. */ data?: boolean }
export interface Change { readBack: string; apply: () => Done | Promise<Done>; /** The text holds app data: never given to a model. */ data?: boolean }
/** 'refuse' covers "two matching entries: says which, does nothing" and "not found". `data`: the text holds app data. */
export type Prepared = { kind: 'confirm'; change: Change } | { kind: 'refuse'; say: string; result: string; data?: boolean }

export interface Confirmer {
  /** Holds the change and reads it back. A change already pending is dropped first (it is never applied). */
  ask(change: Change): Outcome
  /** A change is held and its window has not passed. */
  pending(): boolean
  /** null if nothing is held. */
  answer(text: string): Promise<Outcome | null>
  /** Held and the window has passed: clears it and says so; else null. */
  expire(): Outcome | null
  /** Held: clears it; else null. */
  cancel(): Outcome | null
  /** The last applied change's undo, if recent and not yet used. */
  undo(): Prepared
}

/** How long a held change waits for its yes. */
export const DEFAULT_CONFIRM_WINDOW_MS = 15_000

const YES = new Set(['yes', 'yes please', 'yes do it', 'yes go ahead'])

/** Exactly "yes", "yes please", "yes do it" or "yes go ahead", with at most one "jarvis" opener and one closer. */
export function isClearYes(text: string): boolean {
  const said = normalise(text)
    .replace(/^(?:(?:hey|ok|okay) jarvis|jarvis)(?: |$)/, '')
    .replace(/(?:^| )jarvis$/, '')
  return YES.has(said)
}

export function createConfirmer(o: { now: () => number; windowMs?: number; undoMs?: number }): Confirmer {
  const windowMs = o.windowMs ?? DEFAULT_CONFIRM_WINDOW_MS
  const undoMs = o.undoMs ?? 10 * 60_000
  let held: { change: Change; askedAt: number } | null = null
  let last: { undo: Change; at: number } | null = null

  const late = (h: { askedAt: number }): boolean => o.now() - h.askedAt >= windowMs

  return {
    ask(change) {
      held = { change, askedAt: o.now() }
      return { say: `${change.readBack} Say yes to do it.`, result: 'asked', ...(change.data ? { data: true } : {}) }
    },
    pending: () => held !== null && !late(held),
    async answer(text) {
      const h = held
      if (!h) return null
      held = null // cleared before apply, so a second answer cannot apply it again
      if (late(h)) return { say: 'Too late, so nothing changed.', result: 'too-late' }
      if (!isClearYes(text)) return { say: 'Cancelled. Nothing changed.', result: 'cancelled' }
      try {
        const done = await h.change.apply()
        last = done.undo ? { undo: done.undo, at: o.now() } : null
        return { say: done.say, result: done.result, ...(done.data ? { data: true } : {}) }
      } catch {
        last = null
        return { say: 'Sorry, that failed, so it may not have changed.', result: 'failed' }
      }
    },
    expire() {
      if (!held || !late(held)) return null
      held = null
      return { say: 'No answer, so I cancelled it. Nothing changed.', result: 'timed-out' }
    },
    cancel() {
      if (!held) return null
      held = null
      return { say: 'Cancelled. Nothing changed.', result: 'cancelled' }
    },
    undo() {
      if (last && o.now() - last.at < undoMs) return { kind: 'confirm', change: last.undo }
      return { kind: 'refuse', say: 'There is nothing to undo.', result: 'nothing-to-undo' }
    }
  }
}
