// What Jarvis does with a direct message the user sends to its own Discord bot: the allowed-user filter, inbox
// commands by text, the PIN prompt for approvals, and free text for the Director. Pure logic over injected deps
// (no sockets, no files, no logging). Safety rules: the user's PIN is never passed on, echoed or logged, an
// approval is only ever decided right after a correct PIN for that same item, and a plan hold is only ever lifted
// right after a correct PIN for a "resume".
import { plain } from './discord.ts'
import type { GatewayMessage } from './discordGateway.ts'
import type { ShutReading } from '../shared/planTypes.ts'

export type { GatewayMessage }
export type InboxItem = { id: string; kind: string; from?: string; project: string | null; urgency: 'now' | 'soon' | 'whenever'; question: string; options: string[]; default?: string | null; approval: boolean }
export type Decision = 'approve' | 'reject' | 'answer' | 'ok'
export type PinResult = 'ok' | 'wrong' | 'locked' | 'off' | 'unset'
export interface InboundDeps {
  allowedUserId: () => string | null
  list: () => InboxItem[]
  /** Returns core's one-line outcome. pinVerified is true only right after a correct PIN for this same item. */
  decide: (id: string, decision: Decision, words: string, pinVerified: boolean) => string
  /** Hands the user's words to the Director (its reply comes back separately). false = could not be delivered. */
  tell: (text: string) => Promise<boolean>
  pin: { verify: (pin: string) => PinResult; isSet: () => boolean }
  /** Sends a prompt DM to the user; the sender cleans it. Never awaited for correctness. */
  reply: (text: string) => void
  /** Plan safeguard: hold everything, lift the hold, and read whether the PC is safe to shut down. All optional. */
  pausePlan?: () => string
  resumePlan?: () => string
  shutNow?: () => Promise<ShutReading>
  /** Ends the unattended run; returns the line to say back. */
  stopRun?: () => string
  /** The user's thumb on a finished task (a lead name or task id); returns the line to say back. */
  rateTask?: (want: string, up: boolean, words: string) => string
  /** True when the word is a lead name or task id of a finished task (as the thumb finds it). */
  knowsTask?: (want: string) => boolean
  /** Adds `<project> <text>` to a to-do list; returns the line to say back. */
  addTodo?: (words: string) => string
  /** True while the Claude login is out: nothing is passed on to a session then. */
  loggedOut?: () => boolean
  now?: () => number
}

const MAX_TEXT = 1500
const PIN_WINDOW_MS = 2 * 60_000
const FORWARDS_PER_MINUTE = 6
const MAX_LINES = 15

export function isAllowedDm(m: GatewayMessage, allowedUserId: string | null): boolean {
  if (typeof allowedUserId !== 'string' || !/^\d{17,20}$/.test(allowedUserId)) return false
  return !!m && m.authorId === allowedUserId && m.authorBot === false && m.guildId === null && (m.type === 0 || m.type === 19) && typeof m.content === 'string' && m.content.length > 0
}

const ID = /^q\d{1,6}$/i
const rank = { now: 0, soon: 1, whenever: 2 } as const
const SET_PIN = 'Set a PIN in Jarvis Settings > Discord to approve from here.'
const FAILED = 'Something went wrong; nothing was changed.'
const LOGGED_OUT = 'Claude is logged out on the PC. Log in at the desk. Your message was not passed on.'
const ASK_RESUME = "Nothing is resumed yet. Send your PIN to resume (within 2 minutes), or 'cancel'."
const NO_PIN_RESUME = 'Nothing is resumed. Set a PIN in Jarvis Settings > Discord, or resume at the desk.'
const RESUME_REFUSED: Record<Exclude<PinResult, 'ok'>, string> = {
  wrong: 'Wrong PIN. Nothing is resumed.',
  locked: 'PIN checks are locked for 15 minutes after too many wrong tries. Nothing is resumed.',
  off: 'PIN checks are off after too many wrong tries. Nothing is resumed. Set the PIN again in Jarvis Settings > Discord, or resume at the desk.',
  unset: NO_PIN_RESUME,
}

const stripControls = (s: string): string => [...s].map((c) => (c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160) ? ' ' : c)).join('')
const digitsOnly = (s: string): string | null => (/^\d(?:[\s.,_/\-–—]*\d)*$/.test(s) ? s.replace(/[\s.,_/\-–—]/g, '') : null)

/** Replaces every run of 6 or more digits (any spaces, dots, commas, underscores, slashes or dashes between digits allowed) so no PIN-like number reaches the Director. Independent of the PIN. */
export function hideLongNumbers(text: string): string {
  return String(text ?? '').replace(/\d(?:[\s.,_/\-–—]*\d){5,}/g, '[number left out]')
}

export class Inbound {
  private d: InboundDeps
  private chain: Promise<void> = Promise.resolve()
  /** The one open PIN prompt: an approval of that inbox item, or (id null) lifting the plan hold. */
  private prompt: { id: string | null; expires: number } | null = null
  private forwards: number[] = []

  constructor(d: InboundDeps) {
    this.d = d
  }

  /** Handles one message; messages are processed one at a time in arrival order. Never throws. */
  handle(m: GatewayMessage): Promise<void> {
    const run = this.chain.then(() => this.one(m)).catch(() => undefined)
    this.chain = run
    return run
  }

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  private say(text: string): void {
    try {
      const out = text.split('\n').map((l) => plain(l, 1900)).filter(Boolean).join('\n').slice(0, 1900)
      if (out) this.d.reply(out)
    } catch {
      /* a failed send is the sender's business */
    }
  }

  private async one(m: GatewayMessage): Promise<void> {
    let allowed: string | null = null
    try {
      allowed = this.d.allowedUserId()
    } catch {
      return
    }
    if (!isAllowedDm(m, allowed)) return
    try {
      await this.process(stripControls(m.content).trim())
    } catch {
      this.say(FAILED)
    }
  }

  private promptOpen(): boolean {
    if (this.prompt && this.now() >= this.prompt.expires) this.prompt = null
    return this.prompt !== null
  }

  private async process(text: string): Promise<void> {
    if (!text) return
    if ([...text].length > MAX_TEXT) return this.say('That message is too long for Jarvis (1500 characters at most).')

    // PIN checks come before any other use of the text.
    const digits = digitsOnly(text)
    if (digits !== null && digits.length >= 6 && digits.length <= 12 && this.promptOpen()) return this.verifyPin(digits)
    if (digits !== null && digits.length >= 4 && digits.length <= 12) return this.say('Numbers on their own aren\'t passed to Jarvis, in case they\'re your PIN.')

    const wasOpen = this.promptOpen()
    const words = text.split(/\s+/)
    const cmd = words[0].toLowerCase()
    if (wasOpen && cmd === 'cancel' && words.length === 1) {
      this.prompt = null
      return this.say('Cancelled.')
    }
    if (wasOpen) this.prompt = null // anything else ends the prompt, then is handled normally

    // Plan safeguard words: coded here, no model call. Stopping and reading need no PIN; resuming does.
    const phrase = text.toLowerCase().replace(/[\s.!?]+$/, '').replace(/\s+/g, ' ')
    if (phrase === 'pause' || phrase === 'pause everything') return this.plan(this.d.pausePlan)
    if (phrase === 'stop' || phrase === 'stop the run') return this.plan(this.d.stopRun)
    if (phrase === 'resume' || phrase === 'resume everything') return this.askResume()
    if (phrase === 'safe' || phrase === 'safe to shut down') return this.safe()

    // A thumb on a finished task: `up` alone (the latest task) or `up <lead or task id> [words]`. A second word that
    // names no finished task ("up next") is an ordinary message. Without `knowsTask` any second word is taken as a name.
    if ((cmd === 'up' || cmd === 'down') && this.d.rateTask) {
      if (words.length === 1) return this.say(this.d.rateTask('', cmd === 'up', ''))
      const name = words[1].replace(/[.,!?;:]+$/, '')
      if (name && (!this.d.knowsTask || this.d.knowsTask(name))) {
        return this.say(this.d.rateTask(name, cmd === 'up', hideLongNumbers(words.slice(2).join(' '))))
      }
    }

    if (cmd === 'todo' && this.d.addTodo) return this.say(this.d.addTodo(hideLongNumbers(text.slice(words[0].length).trim())))

    if (words.length === 1) {
      if (cmd === 'help') return this.say(HELP)
      if (cmd === 'inbox' || cmd === 'list') return this.inbox()
      if (cmd === 'cancel') return this.say('Nothing to cancel.')
      if (ID.test(cmd)) return this.open(cmd)
    }
    if (words.length >= 2 && ID.test(words[1])) {
      const id = words[1]
      const rest = hideLongNumbers(words.slice(2).join(' ')) // only the words, never the id
      if (cmd === 'open' && words.length === 2) return this.open(id)
      if (cmd === 'yes' || cmd === 'approve') return this.yes(id, rest, 'approve')
      if (cmd === 'ok' && words.length === 2) return this.yes(id, '', 'ok')
      if (cmd === 'no' || cmd === 'reject') return this.decide(id, 'reject', rest)
      if (cmd === 'answer') return this.answer(id, rest)
    }
    return this.forward(text)
  }

  private plan(f: (() => string) | undefined): void {
    if (!f) return this.say('Jarvis cannot do that just now.')
    let out: string
    try {
      out = f()
    } catch {
      return this.say(FAILED)
    }
    this.say(out)
  }

  private askResume(): void {
    if (!this.d.resumePlan) return this.say('Jarvis cannot do that just now.')
    if (!this.d.pin.isSet()) return this.say(NO_PIN_RESUME)
    this.prompt = { id: null, expires: this.now() + PIN_WINDOW_MS }
    this.say(ASK_RESUME)
  }

  private async safe(): Promise<void> {
    if (!this.d.shutNow) return this.say('Jarvis cannot check that just now.')
    const r = await this.d.shutNow()
    this.say([r.summary, ...r.rows.map((x) => `${x.name}: ${x.verdict}${x.reasons.length ? ` (${x.reasons.join('; ')})` : ''}`)].join('\n'))
  }

  private find(id: string): InboxItem | undefined {
    const want = id.toLowerCase()
    return this.d.list().find((i) => String(i.id).toLowerCase() === want)
  }

  private inbox(): void {
    const items = this.d.list().map((it, n) => ({ it, n })).sort((a, b) => rank[a.it.urgency] - rank[b.it.urgency] || a.n - b.n).map((x) => x.it)
    if (items.length === 0) return this.say('Nothing is waiting for you.')
    const lines = items.slice(0, MAX_LINES).map((it) => {
      const head = `${it.id} [${it.urgency}] ${plain(it.project ?? 'General', 40)}:`
      if (it.approval) return `${head} approval waiting (yes ${it.id}, then your PIN)`
      const opts = (it.options ?? []).slice(0, 6).map((o) => plain(o, 40)).filter(Boolean)
      return `${head} ${plain(it.question, 120)}${opts.length ? ` (options ${opts.join(' / ')})` : ''}`
    })
    if (items.length > MAX_LINES) lines.push(`…and ${items.length - MAX_LINES} more`)
    this.say(lines.join('\n'))
  }

  private open(id: string): void {
    const it = this.find(id)
    if (!it) return this.say(`No inbox item ${id}.`)
    const lines = [`${it.id} [${it.urgency}] ${plain(it.project ?? 'General', 60)}`, plain(it.question, 600)]
    const opts = (it.options ?? []).slice(0, 10).map((o) => plain(o, 60)).filter(Boolean)
    if (opts.length) lines.push(`Options: ${opts.join(' / ')}`)
    if (it.default) lines.push(`Default: ${plain(it.default, 100)}`)
    lines.push(
      it.approval
        ? `To approve: yes ${it.id}, then your PIN. To refuse: no ${it.id}.`
        : it.kind === 'report'
          ? `Reply: yes ${it.id} or no ${it.id} with why.`
          : `Reply: yes ${it.id}, no ${it.id}, or answer ${it.id} <words>.`
    )
    this.say(lines.join('\n'))
  }

  private yes(id: string, words: string, decision: 'approve' | 'ok'): void {
    const it = this.find(id)
    if (!it) return this.say(`No inbox item ${id}.`)
    if (!it.approval) {
      if (decision === 'ok' && it.kind === 'question') return this.say(`Use yes, no or answer for ${it.id}.`)
      return this.say(this.d.decide(it.id, decision, decision === 'ok' ? '' : words, false))
    }
    if (!this.d.pin.isSet()) return this.say(SET_PIN)
    this.prompt = { id: it.id, expires: this.now() + PIN_WINDOW_MS }
    this.say(`Send your PIN to approve ${it.id} (within 2 minutes), or 'cancel'.`)
  }

  private decide(id: string, decision: Decision, words: string): void {
    const it = this.find(id)
    if (!it) return this.say(`No inbox item ${id}.`)
    this.say(this.d.decide(it.id, decision, words, false))
  }

  private answer(id: string, words: string): void {
    const it = this.find(id)
    if (!it) return this.say(`No inbox item ${id}.`)
    if (it.approval) return this.say(`${it.id} is an approval: reply yes ${it.id} or no ${it.id}.`)
    if (it.kind !== 'question' && it.kind !== 'default') return this.say(`${it.id} is a report: reply yes ${it.id} or no ${it.id} with why.`)
    if (!words) return this.say(`Say what: answer ${it.id} <words>.`)
    this.say(this.d.decide(it.id, 'answer', words, false))
  }

  private verifyPin(pin: string): void {
    const p = this.prompt
    if (!p) return
    const result = this.d.pin.verify(pin)
    if (p.id === null) return this.resumeAfterPin(result)
    if (result === 'wrong') return this.say('Wrong PIN.')
    this.prompt = null
    if (result === 'locked') return this.say('PIN approvals are locked for 15 minutes after too many wrong tries.')
    if (result === 'off') return this.say('PIN approvals are off after too many wrong tries; set the PIN again in Jarvis Settings.')
    if (result === 'unset') return this.say(SET_PIN)
    if (result !== 'ok') return this.say(FAILED)
    const it = this.find(p.id)
    if (!it || !it.approval) return this.say(`${p.id} is no longer waiting.`)
    this.say(this.d.decide(it.id, 'approve', '', true))
  }

  private resumeAfterPin(result: PinResult): void {
    if (result !== 'wrong') this.prompt = null // a wrong try leaves the prompt open, as for approvals
    if (result === 'ok') return this.plan(this.d.resumePlan)
    this.say(Object.hasOwn(RESUME_REFUSED, result) ? RESUME_REFUSED[result] : FAILED)
  }

  private async forward(text: string): Promise<void> {
    if (this.d.loggedOut?.()) return this.say(LOGGED_OUT)
    const t = this.now()
    this.forwards = this.forwards.filter((x) => t - x < 60_000)
    if (this.forwards.length >= FORWARDS_PER_MINUTE) return this.say('Slow down a little; Jarvis got your last messages.')
    this.forwards.push(t)
    const ok = await this.d.tell(hideLongNumbers(text))
    if (!ok) this.say('Jarvis couldn\'t take that just now; try again in a moment.')
  }
}

const HELP = [
  'inbox: what is waiting',
  'open q12 (or just q12): the details',
  'yes q12 [words]: approve or accept (approvals ask for your PIN)',
  'no q12 [why]: refuse',
  'answer q12 <words>: answer a question',
  'ok q12: acknowledge',
  'cancel: drop a PIN prompt',
  'pause (or pause everything): hold all starts and wind the leads down',
  'resume (or resume everything): lift the pause, after your PIN',
  'stop (or stop the run): end the unattended run',
  'safe (or safe to shut down): can the PC be shut down now',
  'up <lead or task id> [words] / down <lead or task id> [words]: thumbs on a finished task',
  "todo <project> <text>: add to a project's to-do list",
  'Anything else goes to Jarvis.',
].join('\n')
