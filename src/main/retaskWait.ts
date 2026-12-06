// retask's background half: /compact, wait for the compaction to really happen, then type the new goal. A busy lead
// keeps /compact queued for a long time, and a goal typed before it runs is worked under the old context.

export const COMPACT_POLL_MS = 3000
export const COMPACT_GIVE_UP_MS = 30 * 60_000

/** Added to news about a lead whose new goal is still waiting, so its open task is not closed by mistake. */
export const notSentNote = (waitingFor = 'compaction'): string => ` Its new goal is not sent yet (waiting for ${waitingFor}): do not close its task.`
export const NOT_SENT_NOTE = notSentNote()

export const compactCommand = (goal: string): string => `/compact Keep only what this next goal needs: ${goal.replace(/\s+/g, ' ').slice(0, 300)}`

export interface NewGoal {
  /** False once its task is closed or replaced, or the session has gone: then nothing is typed. */
  wanted(): boolean
  /** Types it; false when it could not be. */
  type(): Promise<boolean>
}

export interface CompactDeps {
  /** Types /compact; false when it could not be. */
  compact(): Promise<boolean>
  /** The last lines of the lead's transcript; throws when there is none to read. */
  tail(): string[]
  /** When given, says whether the step has happened (null = cannot tell) instead of the transcript's compact boundary. */
  done?(): boolean | null
  gaveUp(): void
  failed(): void
}

export interface CompactWait {
  /** A newer goal takes the pending one's place: no second /compact. */
  replace(goal: NewGoal): void
  /** SessionStart (compact) fired. It can come before the boundary line is written, and for an auto compaction too. */
  hook(): void
  /** The session ended or Jarvis is closing: type nothing. */
  cancel(): void
}

export type Slot = { compactWaiter?: CompactWait }

/** A manual compaction since `since`. An auto one is not ours: /compact is still queued. */
function hasManualCompact(lines: string[], since: number): boolean {
  for (const line of lines) {
    if (!line.includes('compact_boundary')) continue
    try {
      const r = JSON.parse(line) as { type?: string; subtype?: string; timestamp?: string; compactMetadata?: { trigger?: string } }
      if (r.type !== 'system' || r.subtype !== 'compact_boundary' || !(Date.parse(r.timestamp ?? '') >= since)) continue
      if (r.compactMetadata?.trigger === 'manual') return true
    } catch {
      /* a half-written line is read again at the next look */
    }
  }
  return false
}

/** Returns at once. `slot.compactWaiter` stays set until the goal is being typed or has been dropped. */
export function queueGoal(slot: Slot, deps: CompactDeps, goal: NewGoal): void {
  if (slot.compactWaiter) return slot.compactWaiter.replace(goal)
  const since = Date.now()
  let newest = goal
  let ended = false
  let cancelled = false

  const stopWaiting = (): void => {
    ended = true
    clearInterval(poll)
    clearTimeout(limit)
  }
  const clear = (): void => {
    if (slot.compactWaiter === waiter) slot.compactWaiter = undefined
  }
  /** Whether the transcript shows our compaction; null when it cannot be read. */
  const compacted = (): boolean | null => {
    try {
      return deps.done ? deps.done() : hasManualCompact(deps.tail(), since)
    } catch {
      return null
    }
  }
  const deliver = async (): Promise<void> => {
    if (ended) return
    stopWaiting()
    // Typed straight after the compact, the goal can be swallowed.
    await new Promise((r) => setTimeout(r, 1000))
    if (cancelled) return
    // type() is called before the slot clears, so there is no moment with nothing pending.
    const typing = newest.wanted() ? newest.type() : null
    clear()
    if (typing && !(await typing)) deps.failed()
  }
  const go = (): void => void deliver().catch(() => {
    clear()
    deps.failed()
  })

  const waiter: CompactWait = {
    replace: (g) => void (newest = g),
    hook: () =>
      void setTimeout(() => {
        // Only a transcript that cannot be read leaves the hook to be believed.
        if (compacted() !== false) go()
      }, 1000),
    cancel: () => {
      cancelled = true
      stopWaiting()
      clear()
    }
  }
  slot.compactWaiter = waiter
  const poll = setInterval(() => {
    if (compacted()) go()
  }, COMPACT_POLL_MS)
  const limit = setTimeout(() => {
    stopWaiting()
    clear()
    if (newest.wanted()) deps.gaveUp()
  }, COMPACT_GIVE_UP_MS)
  // A /compact that could not be typed has nothing to wait for.
  void deps.compact().then((ok) => void (ok || go()), go)
}
