import { compactCommand } from './retaskWait.ts'

export interface RetaskStep {
  mode: 'clear' | 'compact'
  command: string
  /** Present participle: "finished <doing>". */
  doing: string
  /** Negative past: "has not <did>". */
  did: string
}

// The lead prompt is a system prompt file, but the first message's notes (worktree, map, browser) are not: see clearNote.
/** What retask types before the new goal: in an open run /clear (free), otherwise /compact. */
export function retaskStep(inRun: boolean, goal: string): RetaskStep {
  if (inRun) return { mode: 'clear', command: '/clear', doing: 'clearing its context', did: 'cleared its context' }
  return { mode: 'compact', command: compactCommand(goal), doing: 'compacting', did: 'compacted' }
}

/** The start notes that /clear would wipe, joined: worktree note, map note, browser note (each may be empty). */
export function clearNote(wtNote: string, mapNote: string, browserNote: string): string {
  return `${wtNote}${mapNote}${browserNote}`.trim()
}

/** The retask message with the start notes added after a /clear; unchanged when there is no note. */
export function goalAfterClear(message: string, note: string | undefined): string {
  return note ? `${message}\n\nStill true from your start (the /clear removed it):\n${note}` : message
}
