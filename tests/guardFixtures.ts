import { writeFileSync } from 'node:fs'
// @ts-expect-error plain JavaScript hook script without types
import { seenFile } from '../hooks/guard.mjs'

// Shared setup for the guard tests: the guard's record of calls, as a real guard run leaves it.

export type RecordedCall = { id: string; n: string; h?: 1 }
type Entry = Record<string, unknown>
type Block = { type: string; id?: string; name?: string }

/** The browser tool_use calls in transcript entries, in order, as the guard records them (`helper` marks a helper's). */
export function browserCalls(entries: Entry[], prefix: string, helper = false): RecordedCall[] {
  const content = (e: Entry): Block[] => {
    const c = (e.message as { content?: unknown } | undefined)?.content
    return Array.isArray(c) ? (c as Block[]) : []
  }
  return entries
    .flatMap(content)
    .filter((b) => b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string' && b.name.startsWith(prefix))
    .map((b) => ({ id: b.id as string, n: b.name as string, ...(helper ? { h: 1 as const } : {}) }))
}

/** The path of one session's record of calls, next to its seen record. */
export const callsPath = (grantsFile: string, sessionId: string): string => (seenFile(grantsFile, sessionId) as string).replace(/\.json$/, '.calls.json')

/** Writes one session's record of calls next to its seen record, the last entry being the latest call before the next one. */
export function writeCallsRecord(grantsFile: string, sessionId: string, calls: RecordedCall[]): void {
  writeFileSync(callsPath(grantsFile, sessionId), JSON.stringify({ calls }))
}
