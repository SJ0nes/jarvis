// Reads a Jarvis session's reply from its transcript once its turn ends. Lifted out of core.ts so it can be tested
// with fake transcripts; everything it touches outside the transcript is injected.
import { completedTurns, hasOpenTurn, lastReplyEntry, newTurns } from './transcript.ts'

export interface ReplyReaderDeps {
  /** The transcript file of a session, or null before Claude Code has reported it. */
  transcriptOf(id: string): string | null
  sleep(ms: number): Promise<void>
  /** One turn found, oldest first: its reply (null when it wrote none) and how many prompts it folded in. */
  onTurn(id: string, reply: { key: string; text: string } | null, prompts: number): void
  /** Whether a reply key was already said for this session. */
  alreadySaid(id: string, key: string): boolean
  /** Whether the session is working on a turn right now. */
  busy(id: string): boolean
  log(line: string): void
}

export interface ReplyReader {
  /** Queues one read for the session's turn end; one read at a time per session. */
  read(id: string): Promise<void>
  /** The key of the last turn read, per session. */
  lastTurnKey: Record<string, string>
}

export function createReplyReader(deps: ReplyReaderDeps): ReplyReader {
  const lastTurnKey: Record<string, string> = {}
  const readChain: Record<string, Promise<void>> = {}

  /**
   * Claude Code reports the end of a turn a moment before it writes the turn's marker, so a read cannot stop at the
   * first older turn it finds: it emits every closed turn not yet read, oldest first, and keeps looking until the
   * transcript has no open turn (its last prompt has a marker after it).
   */
  async function readNow(id: string): Promise<void> {
    let found = false
    for (let i = 0; i < 80; i++) {
      const t = deps.transcriptOf(id)
      const fresh = newTurns(t ? completedTurns(t) : [], lastTurnKey[id])
      if (fresh.length > 0) {
        found = true
        lastTurnKey[id] = fresh[fresh.length - 1].key
        for (const turn of fresh) {
          // Already said by the fallback below (its marker came late): its messages were taken then.
          if (turn.reply && deps.alreadySaid(id, turn.reply.key)) continue
          deps.onTurn(id, turn.reply, turn.prompts)
        }
      }
      // Nothing is running: a duplicate Stop, or everything is read.
      if (t && !hasOpenTurn(t)) return
      // A newer turn is running and something was read: its own Stop reads it, so stop parsing the transcript.
      if (found && deps.busy(id)) return
      await deps.sleep(100)
    }
    if (found) return
    // A newer turn is still running (a late or duplicate Stop): its text is half written, and its own Stop reads it.
    if (deps.busy(id)) return
    // No turn marker appeared: fall back to the last reply written, if it is new.
    const t = deps.transcriptOf(id)
    const entry = t ? lastReplyEntry(t) : null
    if (entry && entry.text && !deps.alreadySaid(id, entry.key)) {
      deps.onTurn(id, { key: entry.key, text: entry.text }, 1)
      return
    }
    deps.log('n/a (NO-REPLY-IN-TRANSCRIPT): the Director ended a turn but no new reply was found in its transcript.')
  }

  return {
    lastTurnKey,
    read(id) {
      const next = (readChain[id] ?? Promise.resolve()).then(() => readNow(id)).catch(() => undefined)
      readChain[id] = next
      return next
    },
  }
}
