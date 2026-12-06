// Turn-taking in a spoken conversation.

/**
 * Words a sentence cannot end on: a turn ending on one was cut off, even when Whisper added a full stop. Words that can
 * end a sentence ("Thank you.", "I saw her.") are left out: with no stop at all a turn is unfinished anyway.
 */
const TRAILING_WORDS = [
  'and', 'but', 'or', 'because', 'as', 'for', 'at', 'from', 'into', 'with', 'of',
  'the', 'a', 'an', 'my', 'your', 'our', 'their', 'than', 'if', 'um+', 'uh+', 'er+', 'erm', 'can you'
]
const CLOSERS = String.raw`["”')\]]*`
/** A turn that ends like this was cut off mid-sentence: wait for the rest before sending it. */
export const UNFINISHED = new RegExp(String.raw`(\b(?:${TRAILING_WORDS.join('|')})|,)\s*[.…-]*${CLOSERS}$`, 'i')
/** A turn that trails off ("..." or "…", maybe inside quotes or brackets). */
const ELLIPSIS = new RegExp(String.raw`(?:\.{2,}|…)\s*${CLOSERS}$`)
/** A turn that ends on a full stop, question mark or exclamation mark (maybe inside quotes or brackets). */
const STOPPED = new RegExp(String.raw`[.?!]${CLOSERS}$`)

/** Jarvis's name as speech recognition writes it: Jarvis, Javis, Jervis, Jarvus. */
export const NAME = /\bj[ae]r?v[iu]s\b/i

/** Splits a long first sentence at its first comma (or near 60 characters), so its sound is ready sooner. */
export function firstChunk(sentences: string[]): string[] {
  const [first, ...rest] = sentences
  if (!first || first.length <= 70) return sentences
  const comma = first.indexOf(', ')
  const cut = comma >= 15 && comma <= 90 ? comma + 1 : first.lastIndexOf(' ', 60)
  if (cut < 15) return sentences
  return [first.slice(0, cut).trim(), first.slice(cut).trim(), ...rest]
}

/** The energy-quiet that closes one fragment of speech for transcription; the joiner then decides whether the turn is over. */
export const SEGMENT_QUIET_MS = 900

/** The default wait after an unfinished turn (the "Wait for me to finish" setting, in ms). */
export const DEFAULT_PAUSE_MS = 3000
/** How long to wait for more speech after a finished turn, by how it ends. `unfinished` is the default for the setting. */
export const HOLD = { unfinished: DEFAULT_PAUSE_MS, period: 700, question: 400 }

/** Where the pause setting is kept (localStorage, ms). */
export const TURN_PAUSE_KEY = 'jarvis.turnPause'
/** The pause the user chose, read fresh each time: 2000, 3000, 4000 or 5000 ms; anything else is 3000. */
export const turnPauseMs = (): number => {
  const n = Number(localStorage.getItem(TURN_PAUSE_KEY))
  return [2000, 3000, 4000, 5000].includes(n) ? n : DEFAULT_PAUSE_MS
}

/**
 * Milliseconds to hold a transcribed turn before sending it. An unfinished turn (trailing off, ending on a comma, no stop
 * at all, or ending on a function word, which beats a full stop Whisper added) waits `pauseMs`. A finished one waits a
 * short moment: a question can still be mid-thought.
 */
export function holdFor(text: string, pauseMs = DEFAULT_PAUSE_MS): number {
  const t = text.trim()
  if (ELLIPSIS.test(t) || UNFINISHED.test(t) || !STOPPED.test(t)) return pauseMs
  return /[?!]["”')\]]*$/.test(t) ? HOLD.question : HOLD.period
}

/** The same long turn heard twice in a row (a repeat from the recogniser or a double send) is not sent again. */
export function isRepeat(prev: { text: string; at: number } | null, text: string, now: number, withinMs = 15_000): boolean {
  if (!prev || now - prev.at > withinMs) return false
  const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const a = norm(prev.text)
  return a === norm(text) && a.split(' ').length >= 4
}

/** Said alone, this means "go on to the next waiting reply". */
export const NEXT = /^\W*(next( one| please)?|skip( that| it)?|go on|move on)\W*$/i

const SOUND_WORDS = 'cough(?:s|ing)?|laugh(?:s|ing|ter)?|chuckl(?:e|es|ing)|sigh(?:s|ing)?|breath(?:s|ing)?|sniff(?:s|ing)?|clears? throat|clearing throat|blank[_ ]audio|music|silence|noise|applause|inaudible|static'
/** A lone sound tag as Whisper writes it: [cough], (laughs), *coughs*, [BLANK_AUDIO], [Music]. */
const SOUND_TAG = new RegExp(`^\\W*(?:[\\[(*]\\s*(?:${SOUND_WORDS})\\s*[\\])*]\\W*)+$`, 'i')
/** Filler sounds only, in any repetition: "um", "uh, hmm", "mm mm". Real short answers (yes, ok, sure) are not here. */
const FILLER = /^\W*(?:(?:u+m+|u+h+|h+m+|e+r+m*|m{2,}|a+h+m*)\W*)+$/i

/** Said whole, this means "stop talking" (not "end the conversation"). */
export const STOP_TALKING = /^\W*(?:(?:hey |ok(?:ay)? )?jarvis\W+)?(?:please\W+)?(?:stop(?: talking| speaking)?|be quiet|quiet|shush|shut up|that'?s enough|enough)(?:\W+(?:please|jarvis))*\W*$/i

const ASK = '(?:ask (?:the )?director|pass (?:this|that|it) (?:on )?to (?:the )?director|let (?:the )?director (?:answer|handle|take))'
/**
 * The user asked for the Director by name: as an instruction at the start of the turn ("Jarvis, ask the Director…")
 * or closing it ("…, ask the Director."). A mention in passing ("should I ask the Director?") is not a hand-up.
 */
export const ASK_DIRECTOR = new RegExp(`^\\W*(?:(?:hey |ok(?:ay)? )?jarvis\\W+)?(?:(?:please|can you|could you)\\W+)?${ASK}\\b|\\b${ASK}[\\s,]*(?:please|now)?[.!]?\\s*$`, 'i')

export type TurnKind = { kind: 'noise' } | { kind: 'stop-talking' } | { kind: 'director'; text: string } | { kind: 'normal' }

/** Decides free, in code, what a transcribed turn is before any model sees it. A wrong drop is worse than a wrong pass. */
export function classifyTurn(text: string): TurnKind {
  const t = text.trim()
  if (!t || /^[\W_]*$/.test(t) || SOUND_TAG.test(t) || FILLER.test(t)) return { kind: 'noise' }
  if (STOP_TALKING.test(t)) return { kind: 'stop-talking' }
  if (ASK_DIRECTOR.test(t)) return { kind: 'director', text }
  return { kind: 'normal' }
}

import { endsWithQuestion } from '../../shared/question.ts'
export { endsWithQuestion }

type Timer = number | ReturnType<typeof setTimeout>
export interface JoinerOpts {
  /** A finished turn, joined from `parts` fragments. */
  send(text: string, info: { parts: number; ids: number[] }): void
  /** A fragment is being held for the rest of the thought. */
  held?(text: string, ids: number[]): void
  /** The user's turn is in progress (talking, being transcribed or held) or no longer is. A sent turn is sent before busy(false). */
  busy?(on: boolean): void
  /** The wait after an unfinished turn, read each time a turn is held (default 3000 ms). */
  pauseMs?(): number
  setTimer?(fn: () => void, ms: number): Timer
  clearTimer?(t: Timer): void
}

/**
 * Joins fragments of one thought into one turn. The hold only runs while the user is quiet and nothing is being
 * transcribed: speech starting again, or time spent transcribing, never eats into it.
 */
export function createJoiner(o: JoinerOpts) {
  const set = o.setTimer ?? ((fn: () => void, ms: number): Timer => setTimeout(fn, ms))
  const clear = o.clearTimer ?? ((t: Timer): void => clearTimeout(t as never))
  let talking = false
  let pending = 0
  let held: { text: string; ms: number; parts: number; ids: number[] } | null = null
  let timer: Timer | null = null
  const stop = (): void => {
    if (timer) clear(timer)
    timer = null
  }
  let busy = false
  const sync = (): void => {
    const b = talking || pending > 0 || held !== null
    if (b === busy) return
    busy = b
    o.busy?.(b)
  }
  const flush = (): void => {
    const h = held
    held = null
    if (h) o.send(h.text, { parts: h.parts, ids: h.ids })
    sync()
  }
  const arm = (): void => {
    stop()
    if (!held || talking || pending > 0) return
    timer = set(() => { timer = null; flush() }, held.ms)
  }
  return {
    /** The user started or stopped talking. */
    speaking(on: boolean): void {
      talking = on
      sync()
      if (on) stop()
      else arm()
      sync()
    },
    /** An utterance went to be transcribed. */
    transcribing(): void {
      pending++
      sync()
      stop()
    },
    /** Its words. `capped`: the utterance was cut by the length limit, so more of the same thought follows. */
    text(t: string, id: number, capped = false): void {
      pending = Math.max(0, pending - 1)
      const text = held ? `${held.text} ${t}` : t
      const ids = [...(held?.ids ?? []), id]
      const pause = o.pauseMs?.() ?? DEFAULT_PAUSE_MS
      const ms = capped ? pause : holdFor(text, pause)
      held = { text, ms, parts: ids.length, ids }
      o.held?.(text, ids)
      arm()
    },
    /** The utterance gave no words (or was dropped): the hold, if any, carries on. */
    nothing(): void {
      pending = Math.max(0, pending - 1)
      arm()
      sync()
    },
    /** Whether a fragment is waiting for the rest. */
    waiting: (): boolean => held !== null,
    reset(): void {
      stop()
      held = null
      pending = 0
      talking = false
      sync()
    }
  }
}

export interface ReplyQueueOpts {
  /** Shows and says one reply; true when it was spoken aloud. */
  speak(text: string): Promise<boolean>
  /** The number of replies still waiting. */
  changed?(n: number): void
  /** A reply came in while the queue was waiting for the user: it is held, not spoken yet. */
  held?(text: string): void
  /** How long to wait for the user's answer to a spoken question. */
  answerMs?: number
  /** How long to wait for Jarvis's reply to the user's answer. */
  responseMs?: number
  setTimer?(fn: () => void, ms: number): Timer
  clearTimer?(t: Timer): void
}

/**
 * Replies are said one at a time. After one that ends with a question (or that the user talked over), the queue waits
 * for the user, even when nothing else is queued yet: a reply that arrives meanwhile (an event, not a reply to the
 * user) is held, not spoken. The wait ends with the user's answer and Jarvis's reply to it, a timeout, "next" or
 * clear. A reply made to the user's own turn (`first`) goes first and is never held. An `urgent` reply is spoken next
 * even during the wait, which stays in force for the others.
 */
export function createReplyQueue(o: ReplyQueueOpts) {
  const set = o.setTimer ?? ((fn: () => void, ms: number): Timer => setTimeout(fn, ms))
  const clear = o.clearTimer ?? ((t: Timer): void => clearTimeout(t as never))
  const answerMs = o.answerMs ?? 180_000
  const responseMs = o.responseMs ?? 90_000
  interface Item { text: string; urgent: boolean }
  let items: Item[] = []
  let running = false
  let hold = false
  let asking = false // a spoken question has not been answered yet; outlives the run loop
  let userOn = false // the user is talking, or their turn is being transcribed or joined: nothing starts
  let release: (() => void) | null = null
  let timer: Timer | null = null
  let answers = 0
  let waitMs = answerMs
  const notify = (): void => o.changed?.(items.length)
  const arm = (ms: number): void => {
    if (timer) clear(timer)
    waitMs = ms
    timer = set(() => wake(), ms)
  }
  const nudge = (): void => {
    const r = release
    release = null
    r?.()
  }
  const wake = (): void => {
    if (timer) clear(timer)
    timer = null
    hold = false
    asking = false
    waitMs = answerMs
    nudge()
    void run()
  }
  const waitForUser = (): Promise<void> =>
    new Promise((resolve) => {
      release = resolve
      if (!timer) arm(waitMs)
    })
  async function run(): Promise<void> {
    if (running) return
    running = true
    try {
      while (items.length) {
        // Never start a reply, urgent or not, while the user is taking their turn.
        if (userOn) {
          await new Promise<void>((resolve) => { release = resolve })
          continue
        }
        // Urgent news may cut into a question wait, never into the user talking over Jarvis (a pause) or their turn (above).
        if (hold && !(asking && items[0].urgent)) {
          await waitForUser()
          continue
        }
        const item = items.shift()!
        const text = item.text
        notify()
        const seen = answers
        const spoken = await o.speak(text)
        // The user began their turn before any of it played: it goes back to the front, to be said after their turn.
        if (!spoken && userOn) {
          items.unshift(item)
          notify()
          continue
        }
        if (spoken && seen === answers && endsWithQuestion(text)) {
          hold = true
          asking = true
          arm(answerMs)
        }
      }
    } finally {
      running = false
      if (!asking) hold = false
    }
  }
  return {
    /**
     * `first`: a reply to the user's own turn; it goes ahead of the waiting ones and ends any wait. `urgent`: spoken
     * next, ahead of the other waiting ones, without ending the wait. Anything else is held while waiting for the user.
     */
    push(text: string, opts: { first?: boolean; urgent?: boolean } = {}): void {
      if (opts.first) {
        items.unshift({ text, urgent: false })
      } else if (opts.urgent) {
        const at = items.findIndex((i) => !i.urgent)
        items.splice(at < 0 ? items.length : at, 0, { text, urgent: true })
      } else {
        items.push({ text, urgent: false })
        if (hold) o.held?.(text)
      }
      notify()
      if (opts.first) wake()
      else if (opts.urgent) nudge()
      void run()
    },
    /** The user talked over Jarvis: hold the rest until they have spoken. */
    pause(): void {
      if (running || items.length) hold = true
    },
    /** The user's turn was sent: wait for Jarvis's reply to it, not for the next waiting one. */
    answered(): void {
      answers++
      if (asking || (items.length && (hold || release || userOn))) {
        hold = true
        arm(responseMs)
      }
    },
    /**
     * The user started or finished taking their turn (talking, being transcribed, held for the rest). While on, no reply
     * starts. Off without an answered() in between (noise, an ignored turn): the waiting replies are spoken as normal.
     */
    userTurn(on: boolean): void {
      userOn = on
      if (on) return
      nudge()
      void run()
    },
    /** "Next": go on to the next waiting reply now. */
    next(): void {
      wake()
    },
    /** Drops every waiting reply. */
    clear(): void {
      items = []
      notify()
      wake()
    },
    size: (): number => items.length,
    /** Whether the queue is holding replies back for the user. */
    holding: (): boolean => hold && items.length > 0
  }
}
