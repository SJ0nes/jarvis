// The gate test's own checks, kept apart from the script so they can be tested without starting anything.
import { trusted } from '../src/main/leadExit.ts'

const NO_LEAD_LIMIT_MS = 5 * 60_000

/** One line saying what the user must do when Claude Code would not start in the gate project; null when it would. */
export function untrustedLine(folder: string, isTrusted: (folder: string) => boolean = trusted): string | null {
  if (isTrusted(folder)) return null
  return `The gate project is not trusted: run \`claude\` once in that folder (${folder}), choose "Yes, I trust this folder" (the preselected choice is "No, exit", so pressing Enter alone declines), then rerun the gate.`
}

/** The sessions that are leads: not the Director and not the front voice. */
export function leadSessions<T extends { id: string }>(sessions: T[]): T[] {
  return sessions.filter((s) => s.id !== 'director' && s.id !== 'front')
}

/** One line saying the gate is giving up because no lead has started in time; null while there is still reason to wait. */
export function noLeadLine(leadSeen: boolean, msSinceTold: number): string | null {
  if (leadSeen || msSinceTold < NO_LEAD_LIMIT_MS) return null
  return `No lead started within ${NO_LEAD_LIMIT_MS / 60_000} minutes of the task being told; the gate is stopping.`
}
