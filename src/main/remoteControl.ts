// Copied from an earlier app.
// Remote control: connects a Claude Code pane to the Claude app under the pane's name.
// After an app restart a resumed pane says it is still connected while the Claude app sees nothing, so a reconnect
// always disconnects first if the pane reports a connection, then connects again.
// There is no server-side liveness check: "active" means the local Claude Code process says it connected.
import type { PaneStatus, RemoteResult } from '../shared/types'

export interface RemoteDeps {
  /** Types into the pane; false once the pane is gone. */
  write(id: string, data: string): boolean
  /** Count of output characters the pane has produced so far. */
  mark(id: string): number
  /** The pane's output produced after a mark (raw, with terminal codes). */
  since(id: string, mark: number): string
  status(id: string): PaneStatus | null
}

export interface RemoteTiming {
  /** Pause between typing and pressing a key, so Claude Code takes them as separate keystrokes. */
  keyGap: number
  poll: number
  /** How long a busy pane may stay busy before the reconnect gives up. */
  busyWait: number
  /** How long Claude Code may take to answer the command. */
  answerWait: number
}

const DEFAULT_TIMING: RemoteTiming = { keyGap: 300, poll: 250, busyWait: 120_000, answerWait: 20_000 }

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
export const ANSI = new RegExp(ESC + '(?:\\[[0-?]*[ -/]*[@-~]|\\][^' + BEL + ']*' + BEL + '|[@-Z\\\\-_])', 'g')

/** Terminal output as plain text with all whitespace removed (Claude Code draws spaces as cursor moves). */
export function compact(raw: string): string {
  return raw.replace(ANSI, '').replace(/\s+/g, '')
}

type Answer = 'active' | 'panel' | 'disconnected' | 'failed'
const ANSWERS: [Answer, RegExp][] = [
  ['failed', /Couldn.?treconnect|Previoussessionisunavailable|\/rcfailed/gi],
  // A narrow pane cuts the panel's lines ("Disconnect th…"), so match the shortest parts that stay whole.
  ['panel', /Disconnectth|ShowQRcode/gi],
  ['active', /remote-controlisactive/gi],
  ['disconnected', /RemoteControldisconnected/gi]
]

/** The latest answer Claude Code gave in some output, if any (the panel text stays in the output after Disconnect). */
export function answerIn(raw: string): Answer | null {
  const text = compact(raw)
  let best: Answer | null = null
  let at = -1
  for (const [answer, re] of ANSWERS) {
    for (const m of text.matchAll(re)) {
      if (m.index > at) {
        at = m.index
        best = answer
      }
    }
  }
  return best
}

/** The pane name as a command argument: one line, no control characters. */
export function sessionName(name: string): string {
  const printable = [...name].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c)).join('')
  return printable.replace(/\s+/g, ' ').trim().slice(0, 80)
}

const UP = `${ESC}[A`

export function createRemoteControl(deps: RemoteDeps, timing: Partial<RemoteTiming> = {}) {
  const t = { ...DEFAULT_TIMING, ...timing }
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
  const running = new Map<string, Promise<RemoteResult>>()

  /** Waits until the pane is idle or done; a pane that is working or waiting on a question is never typed into. */
  async function waitIdle(id: string, busyWait: number): Promise<RemoteResult | null> {
    const end = Date.now() + busyWait
    for (;;) {
      const s = deps.status(id)
      if (s === null) return 'closed'
      if (s === 'idle' || s === 'done') return null
      if (Date.now() >= end) return 'busy'
      await sleep(t.poll)
    }
  }

  /** Sends keys one at a time with a short gap; false once the pane is gone. */
  async function keys(id: string, ...seq: string[]): Promise<boolean> {
    for (let i = 0; i < seq.length; i++) {
      if (i > 0) await sleep(t.keyGap)
      if (!deps.write(id, seq[i])) return false
    }
    return true
  }

  /** Waits for one of the wanted answers in output after the mark. */
  async function waitFor(id: string, mark: number, wanted: Answer[]): Promise<Answer | 'timeout' | 'closed'> {
    const end = Date.now() + t.answerWait
    for (;;) {
      if (deps.status(id) === null) return 'closed'
      const a = answerIn(deps.since(id, mark))
      if (a && wanted.includes(a)) return a
      if (Date.now() >= end) return 'timeout'
      await sleep(t.poll)
    }
  }

  async function run(id: string, name: string, busyWait: number): Promise<RemoteResult> {
    const arg = sessionName(name)
    if (!arg) return 'failed'
    const busy = await waitIdle(id, busyWait)
    if (busy) return busy
    for (let attempt = 0; attempt < 2; attempt++) {
      const mark = deps.mark(id)
      if (!(await keys(id, `/remote-control ${arg}`, '\r'))) return 'closed'
      const a = await waitFor(id, mark, ['active', 'panel', 'failed'])
      // No answer: Esc closes a panel the matcher may have missed, so the pane is never left in it.
      if (a === 'timeout') await keys(id, ESC)
      if (a !== 'panel') return a === 'disconnected' ? 'failed' : a
      // The pane says it is connected: choose "Disconnect this session" (two up from Continue), then connect again.
      if (attempt > 0) {
        await keys(id, ESC)
        return 'failed'
      }
      const before = deps.mark(id)
      if (!(await keys(id, UP, UP, '\r'))) return 'closed'
      const d = await waitFor(id, before, ['disconnected', 'failed'])
      if (d !== 'disconnected') {
        if (d === 'timeout') await keys(id, ESC)
        return d === 'closed' ? 'closed' : d === 'failed' ? 'failed' : 'timeout'
      }
      await sleep(t.keyGap * 3)
    }
    return 'failed'
  }

  return {
    /**
     * Reconnects one pane; a second call while one runs for the same pane gets the same result.
     * busyWait overrides how long to wait for a busy pane to go idle.
     */
    reconnect(id: string, name: string, busyWait = t.busyWait): Promise<RemoteResult> {
      const current = running.get(id)
      if (current) return current
      const p = run(id, name, busyWait).finally(() => running.delete(id))
      running.set(id, p)
      return p
    }
  }
}
