// Where a finished turn came from, given the messages Jarvis sent into the session (oldest first).
export type Origin = 'desk' | 'discord' | 'event' | 'phone'
export interface QueuedSend {
  origin: Origin
  urgent: boolean
  facts?: EventFacts
}

/** What a queued event carries about itself, read when it is queued, to decide whether the reply may go to Discord. */
export interface EventFacts {
  /** The leads it is news about; none means it is not a lead event. */
  leads: string[]
  /** The user asked to be told about one of those leads' tasks. */
  tellWhenDone: boolean
  /** A guard refusal or approval ask, or something merged in that is not lead news: the reply stays off Discord. */
  holdBack: boolean
  /** How many approval items had been filed by then. */
  approvalsSeen: number
  /** How many messages to leads the guard had held were sent by then. */
  guardSendsSeen: number
  /** Ids of the lead reports carried, for the review events only. */
  reports?: string[]
}

/**
 * The facts of a batch or a folded turn: anything true of one is true of all. A line or send with no facts is not known
 * to be lead news, so it holds the whole back.
 */
export function mergeFacts(all: (EventFacts | undefined)[]): EventFacts | undefined {
  const known = all.filter((f) => f !== undefined)
  if (!known.length) return undefined
  const reports = [...new Set(known.flatMap((f) => f.reports ?? []))]
  return {
    ...(reports.length ? { reports } : {}),
    leads: [...new Set(known.flatMap((f) => f.leads))],
    tellWhenDone: known.some((f) => f.tellWhenDone),
    holdBack: known.length < all.length || known.some((f) => f.holdBack),
    approvalsSeen: Math.min(...known.map((f) => f.approvalsSeen)),
    guardSendsSeen: Math.min(...known.map((f) => f.guardSendsSeen))
  }
}

/**
 * Removes the messages one turn took from the front of the queue. A turn takes one per prompt, because Claude Code folds
 * messages sent while a turn runs into that turn. Desk beats discord beats phone beats event; a prompt with nothing queued was typed
 * in the Claude app over Remote Control, so it counts as phone.
 */
export function takeTurn(queue: QueuedSend[], prompts: number): QueuedSend {
  const want = Math.max(1, prompts)
  const taken = queue.splice(0, want)
  const ranOut = taken.length < want
  const origin: Origin = taken.some((q) => q.origin === 'desk')
    ? 'desk'
    : taken.some((q) => q.origin === 'discord')
      ? 'discord'
      : ranOut || taken.some((q) => q.origin === 'phone')
        ? 'phone'
        : 'event'
  const facts = mergeFacts(taken.map((q) => q.facts))
  return { origin, urgent: taken.some((q) => q.urgent), ...(facts ? { facts } : {}) }
}
