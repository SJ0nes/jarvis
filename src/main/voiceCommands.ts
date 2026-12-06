// Everyday spoken commands answered by code, so they cost no model tokens: a desk turn is matched against a fixed list
// before any session sees it. Heard words only ever select an entry; they are never passed on or run.
import type { ClaudeUsage, PlanLimit } from '../shared/types'
import type { Prepared } from './voiceConfirm.ts'
import type { ShutReading } from '../shared/planTypes.ts'

/** What a command does. Nothing that always needs the user (spend, send, delete and so on) exists by voice. */
export type Effect = 'read' | 'change'

export interface Outcome {
  /** The line said back to the user. */
  say: string
  /** For the log: 'ok' or a short reason. */
  result: string
  /** The line holds an app's data: it is shown and said here, and never given to a session. */
  data?: boolean
}

export interface VoiceCommand {
  id: string
  effect: Effect
  /** The app it acts on, from the profile. */
  app?: string
  /** Whole sentences that select it. */
  phrases: string[]
  /** `said` is the heard sentence as core received it, for a command that takes words from it. */
  run: (said?: string) => Outcome | Promise<Outcome>
  /**
   * A spoken change: core calls this instead of `run`, reads the change back and applies it only on a clear yes. Needs
   * effect 'change'. Core passes the heard sentence for a command that takes its values from it (it may arrive raw).
   */
  confirm?: (said: string) => Prepared | Promise<Prepared>
  /** True when the normalised sentence, openers stripped, is the shape of this command. Checks the words only, reads nothing. */
  hears?: (said: string) => boolean
}

/** The `run` of a command that has `confirm`; core never calls it. */
export function confirmOnly(): Outcome {
  return { say: 'Sorry, that failed.', result: 'failed' }
}

/** Lowercase, apostrophes dropped, all other punctuation to single spaces. */
export function normalise(text: string): string {
  return text.toLowerCase().replace(/['’‘ʼ`´]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
}

/** The sentence without the openers and closers allowed around a command. */
export function bare(text: string): string {
  return normalise(text)
    .replace(/^(?:(?:hey|ok|okay) jarvis|jarvis)(?: |$)/, '')
    .replace(/^(?:please|can you|could you)(?: |$)/, '')
    .replace(/(?:^| )(?:please|jarvis)$/, '')
}

/** The one command whose phrase is the whole sentence; null when none is, or more than one is. */
export function matchCommand(commands: readonly VoiceCommand[], text: string): VoiceCommand | null {
  const said = bare(text)
  if (!said) return null
  const hits = commands.filter((c) => (c.effect === 'read' || c.effect === 'change') && (!c.confirm || c.effect === 'change') && (c.phrases.some((p) => normalise(p) === said) || c.hears?.(said) === true))
  return hits.length === 1 ? hits[0] : null
}

export interface ReadDeps {
  now: () => number
  /** Items waiting in the inbox. */
  inbox: () => number
  /** Running leads, without Jarvis's own sessions. */
  leads: () => { name: string; status: string }[]
  limits: () => ClaudeUsage['limits']
  /** Plan safeguard (all three or none): hold everything, lift the hold, and read the safe-to-shut-down summary. */
  pausePlan?: () => string
  resumePlan?: () => string
  shutNow?: () => Promise<ShutReading>
  /** The user's thumb on a finished task; `want` is a lead or task id, empty for the latest. Returns the line to say. */
  rateTask?: (want: string, up: boolean, words: string, loose?: boolean) => string
}

/** "thumbs up", "thumbs down for jarvis, it missed the point": the thumb, the lead named (may be empty) and the words after it. */
export function parseThumbs(said: string): { up: boolean; want: string; words: string; explicit: boolean } | null {
  const m = said.trim().match(/^thumbs?[\s,.-]*(up|down)\b[\s,.:;!?-]*(.*)$/is)
  if (!m) return null
  const explicit = /^(?:for|on|to)\s+/i.test(m[2].trim())
  let tail = m[2].trim().replace(/^(?:for|on|to)\s+/i, '')
  // A comma ends the lead's name; without one the first word is the name.
  const comma = tail.indexOf(',')
  const want = (comma >= 0 ? tail.slice(0, comma) : tail.split(/\s+/)[0] ?? '').trim()
  tail = comma >= 0 ? tail.slice(comma + 1) : tail.slice(want.length)
  return { up: m[1].toLowerCase() === 'up', want: want.replace(/[.!?;:]+$/, ''), words: tail.replace(/^[\s,.:;-]+/, '').trim(), explicit }
}

const STATUS: Record<string, string> = { starting: 'is starting', working: 'is working', needs: 'needs an answer', done: 'has finished its turn', idle: 'is idle' }

const ok = (say: string): Outcome => ({ say, result: 'ok' })

function usage(limits: ClaudeUsage['limits'], now: number): Outcome {
  if (!limits) return { say: 'Plan usage is not available: there is no current reading from Claude Code.', result: 'not-available' }
  const line = (label: string, l: PlanLimit | null): string => (l ? `${label}: ${Math.round(l.usedPct)} percent used.` : `${label}: not available, no current reading for it.`)
  const minutes = Math.floor((now - limits.at) / 60_000)
  const age = minutes < 120 ? `${minutes} minutes` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} hours` : `${Math.floor(minutes / (24 * 60))} days`
  const old = now - limits.at > 10 * 60_000 ? ` That reading is ${age} old.` : ''
  return ok(`${line('Five hour limit', limits.fiveHour)} ${line('Weekly limit', limits.sevenDay)}${old}`)
}

/** The commands that only read something Jarvis already knows. */
export function readCommands(d: ReadDeps): VoiceCommand[] {
  const { pausePlan, resumePlan, shutNow, rateTask } = d
  const plan: VoiceCommand[] = []
  // A thumb is the user's own, so it exists only here, by voice; no Director tool gives one.
  if (rateTask) {
    plan.push({
      id: 'thumbs',
      effect: 'change',
      phrases: [],
      hears: (said) => /^thumbs? (?:up|down)(?: |$)/.test(said),
      run: (said) => {
        // The opener is stripped but the closer is kept: "thumbs up jarvis" names a lead called jarvis.
        const p = parseThumbs((said ?? '').replace(/^\s*(?:(?:hey|ok|okay)[\s,]+jarvis|jarvis)[\s,]+/i, '').replace(/^\s*(?:please|can you|could you)[\s,]+/i, ''))
        return p ? ok(rateTask(p.want, p.up, p.words, !p.explicit)) : { say: 'Sorry, that failed.', result: 'failed' }
      }
    })
  }
  // Pausing and resuming run at once (no read-back): pausing only stops, and only the user's own voice resumes.
  if (pausePlan) plan.push({ id: 'pause-everything', effect: 'change', phrases: ['pause everything'], run: () => ok(pausePlan()) })
  if (resumePlan) plan.push({ id: 'resume-everything', effect: 'change', phrases: ['resume', 'resume everything'], run: () => ok(resumePlan()) })
  if (shutNow) {
    plan.push({
      id: 'safe-to-shut-down',
      effect: 'read',
      phrases: ['is it safe to shut down', 'safe to shut down', 'is it safe to shut the pc down', 'is it safe to shut down the pc'],
      run: async () => {
        const r = await shutNow()
        const trouble = r.rows.filter((x) => x.verdict !== 'yes').map((x) => `${x.name}: ${x.verdict === 'no' ? 'no' : 'not available'}${x.reasons.length ? `, ${x.reasons.join(', ')}` : ''}`)
        return ok(trouble.length ? `${r.summary} ${trouble.join('. ')}.` : r.summary)
      }
    })
  }
  return [
    ...plan,
    {
      id: 'time',
      effect: 'read',
      phrases: ['what time is it', 'whats the time'],
      run: () => ok(`It is ${new Date(d.now()).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`)
    },
    {
      id: 'inbox',
      effect: 'read',
      phrases: ['inbox count', 'how many in my inbox', 'how many items are in my inbox', 'how many things are in my inbox'],
      run: () => {
        const n = d.inbox()
        return ok(n === 0 ? 'Your inbox is empty.' : n === 1 ? 'There is 1 item in your inbox.' : `There are ${n} items in your inbox.`)
      }
    },
    {
      id: 'leads',
      effect: 'read',
      phrases: ['which leads are running', 'what leads are running', 'which leads are working'],
      run: () => {
        const leads = d.leads()
        if (!leads.length) return ok('No leads are running.')
        return ok(`${leads.length} ${leads.length === 1 ? 'lead' : 'leads'}: ${leads.map((l) => `${l.name} ${STATUS[l.status] ?? l.status}`).join('; ')}.`)
      }
    },
    {
      id: 'usage',
      effect: 'read',
      phrases: ['plan usage', 'whats my plan usage', 'what is my plan usage', 'how much of my plan have i used'],
      run: () => usage(d.limits(), d.now())
    }
  ]
}
