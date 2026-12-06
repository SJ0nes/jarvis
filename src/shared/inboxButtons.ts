// The buttons an inbox item shows, given what is typed in its comment box. Pure, so the choice is tested. The first
// button of a kind is its primary one.

import { isSkip } from './skipWords.ts'

export interface ButtonItem {
  /** Filed from a lead's held turn (a question it waits on, or only guard refusals): never a note. */
  held?: 'question' | 'refusal'
  /** login: the Claude login is out or about to expire, or is back with leads to resume. */
  kind: 'question' | 'report' | 'default' | 'login'
  from: string
  question: string
  options: string[]
  default: string | null
  /** Answering yes lets a guarded action run once: only an explicit yes or no is offered. */
  approval?: boolean
  /** Fixed answers for an approval (a merge): with an empty box one button each, recording its exact label. */
  approvalChoices?: string[]
  /** Entries listed under the question: on an approval, a batch. */
  items?: unknown[] | null
  /** True only for the away report: each entry can be overturned. */
  overturnable?: boolean
}

export interface InboxButton {
  label: string
  primary: boolean
  /** Press = record this decision now. */
  decision?: 'approve' | 'reject' | 'answer' | 'ok'
  comment?: string
  /** The "Use default" button, shown beside the default's wording. */
  isDefault?: boolean
  /** The box holds only "next", "skip" or "later": a press records nothing. */
  skip?: boolean
  /** Press = open the login panel on the desk; nothing is recorded. */
  open?: 'login'
}

// Must not start with a yes word: grantsApproval in src/main/delivery.ts grants a guard approval key on a plain yes.
export const YOUR_CALL = 'Your call: do what you recommend.'
// The answer to a note with an empty box. It must not start with a yes word either, and must not read as consent to
// anything. With text in the box the user's own words are sent instead: a note is never a guarded item.
export const NOTED = 'Noted. This only acknowledges the note: do not act on it or start anything.'
// The only press on an item that holds guard refusals alone. Not a yes word either: it allows nothing.
export const ASK_APPROVAL = 'Ask me to approve it. Nothing is allowed yet.'
export const SKIPPED ='That leaves it here; nothing was sent.'

/** The answer, then the user's comment. */
const withWords = (answer: string, words: string): string => (words ? `${/[.!?]$/.test(answer) ? answer : `${answer}.`} ${words}` : answer)

const ACK = /^(ok|okay|yes|read|noted)[.!]?$/i

/** A question that asks nothing: no "?" anywhere, no approval or default, and no real choice among its options. */
export function isNote(item: ButtonItem): boolean {
  if (item.kind !== 'question' || item.held || item.approval || item.default || item.question.includes('?')) return false
  return !item.options.length || (item.options.length === 1 && ACK.test(item.options[0].trim()))
}

// The labels are fixed. With an empty box the recorded words are always exactly Yes / No (grantsApproval depends on
// it). With any text there is no yes at all, and the recorded answer does not start with a word grantsApproval accepts: a
// comment ("only a dry run") cannot narrow what runs. The item's own options are never used, for the same reason.
function approvalButtons(item: ButtonItem, words: string): InboxButton[] {
  if (words) return [{ label: 'Refuse, with comment', primary: true, decision: 'answer', comment: `No. ${words}` }]
  if (item.approvalChoices?.length) return item.approvalChoices.map((c, i) => ({ label: c, primary: i === item.approvalChoices!.length - 1, decision: 'answer' as const, comment: c }))
  return [
    { label: item.items?.length ? 'Yes, allow these' : 'Yes, allow it', primary: true, decision: 'answer', comment: 'Yes' },
    { label: 'No, refuse', primary: false, decision: 'answer', comment: 'No' }
  ]
}

function questionButtons(item: ButtonItem): InboxButton[] {
  if (isNote(item)) return [{ label: 'Got it', primary: true, decision: 'answer', comment: NOTED }]
  // Stopped by the guard and nothing asked: no one-press go-ahead, only a request for the real approval.
  if (item.held === 'refusal') return [{ label: 'Ask me to approve it', primary: true, decision: 'answer', comment: ASK_APPROVAL }]
  if (item.options.length) return item.options.map((o, i) => ({ label: o, primary: i === 0, decision: 'answer' as const, comment: o }))
  if (isYesNo(item.question))
    return [
      { label: 'Yes', primary: true, decision: 'answer', comment: 'Yes' },
      { label: 'No', primary: false, decision: 'answer', comment: 'No' }
    ]
  return [{ label: 'Do what you recommend', primary: true, decision: 'answer', comment: YOUR_CALL }]
}

// Yes/no-shaped: the LAST sentence ends in "?", and after an optional lead-in (up to the last ';' or ':') it starts with
// an auxiliary or modal plus a pronoun (do you, is it, should we ...) or "want me to" / "ok to" / "happy to", with no " or ".
const AUX = /^(do|does|did|is|are|was|were|can|could|should|shall|will|would|want|have|has|may)\s+(you|i|we|it|they|he|she|this|that|there)\b/i
const LEAD = /^(want me to|ok to|okay to|happy to)\b/i

export function isYesNo(question: string): boolean {
  const text = question.trim()
  const last = text.split(/(?<=[.!?])\s+/).pop() ?? ''
  if (!last.endsWith('?') || / or /i.test(last)) return false
  const body = last.slice(Math.max(last.lastIndexOf(';'), last.lastIndexOf(':')) + 1).trim().replace(/^["'“‘(\-–—\s]+/, '')
  return AUX.test(body) || LEAD.test(body)
}

/** The reject text for an away report: "overturn 2,5", then the user's own words. Numbers ascending, no repeats. */
export function overturnComment(nums: number[], comment: string): string {
  const list = [...new Set(nums)].sort((a, b) => a - b).join(',')
  const words = comment.trim()
  return `overturn ${list}` + (words ? '. ' + words : '')
}

function choices(item: ButtonItem, ticked: number[], words: string): InboxButton[] {
  // Before everything else, so no kind can offer a guarded item a button that records the user's words as a yes.
  if (item.approval) return approvalButtons(item, words)
  // The offer to resume the leads an outage stopped, made once the login is back.
  if (item.kind === 'login' && item.from === 'login-resume') return item.options.map((o, i) => ({ label: o, primary: i === 0, decision: 'answer' as const, comment: o }))
  if (item.kind === 'login') return [{ label: 'Log in', primary: true, open: 'login' }]
  if (item.overturnable)
    return ticked.length
      ? [{ label: `Overturn ${new Set(ticked).size}`, primary: true, decision: 'reject', comment: overturnComment(ticked, words) }]
      : [{ label: 'Keep all', primary: true, decision: 'approve', comment: words }]
  if (item.kind === 'question') {
    const out = questionButtons(item).map((b) => ({ ...b, comment: isNote(item) ? words || NOTED : withWords(b.comment!, words) }))
    if (words) out.push({ label: 'Send comment', primary: false, decision: 'answer', comment: words })
    if (item.default) out.push({ label: 'Use default', primary: false, decision: 'answer', comment: withWords(item.default, words), isDefault: true })
    return out
  }
  if (item.kind === 'report') {
    const verdict = (label: string, decision: 'approve' | 'reject'): InboxButton => ({ label, primary: decision === 'approve', decision, comment: words })
    if (item.from === 'brief' || item.from === 'posts' || item.from === 'run') return [verdict('Mark read', 'approve')]
    if (item.from === 'brief-missed') return [verdict('Run it now', 'approve'), verdict('Skip today', 'reject')]
    if (item.from === 'brief-rules') return [verdict('Use new rules', 'approve'), verdict('Keep current rules', 'reject')]
    return [verdict('Approve report', 'approve'), verdict('Reject', 'reject')]
  }
  return words
    ? [{ label: 'Send change', primary: true, decision: 'answer', comment: words }, { label: 'OK', primary: false, decision: 'ok', comment: words }]
    : [{ label: 'OK', primary: true, decision: 'ok' }]
}

/** `comment` is what is in the box. `ticked` only matters for the away report: Keep all, or Overturn N once ticked. */
export function buttonsFor(item: ButtonItem, ticked: number[] = [], comment = ''): InboxButton[] {
  const words = comment.trim()
  const out = choices(item, ticked, words)
  if (!isSkip(words)) return out
  return out.map(({ label, primary, isDefault }) => ({ label, primary, isDefault, skip: true }))
}

/**
 * What Enter in the box presses, or null. Only ever a way of sending the comment: never an approval and never the away
 * report's keep. A report has no way to send a comment without deciding it, so Enter does nothing there.
 */
export function enterFor(item: ButtonItem, ticked: number[], comment: string): InboxButton | null {
  if (!comment.trim()) return null
  const out = buttonsFor(item, ticked, comment)
  if (out[0].skip || item.approval) return out[0]
  // The away report as a whole: keeping and overturning are both decisions, made with their buttons.
  if (item.overturnable) return null
  if (item.kind === 'question') return [...out].reverse().find((b) => b.label === 'Send comment') ?? null
  // A report, or an applied default: the comment could go two ways, so a button says which.
  return null
}

/** The line under the box saying what its text will and will not do, or null. */
export function boxHint(item: ButtonItem, comment: string): string | null {
  const words = comment.trim()
  if (!words) return null
  if (isSkip(words)) return SKIPPED
  if (item.approval) return 'A comment cannot narrow what runs. To allow it, clear the box. Sending a comment refuses this one.'
  if (item.kind === 'default') return 'Send change replaces the default with your words. OK keeps it and sends them as a comment.'
  if (item.kind !== 'report' || item.overturnable) return null
  // What core does with each: a post's and a brief item's comment go to the Director, a post's text never with it.
  if (item.from === 'posts') return 'Press a button to send your comment to the Director. The post’s text is not sent.'
  if (item.from.startsWith('brief') || item.from === 'run') return 'Press a button to send your comment to the Director.'
  return 'Press a button to send your comment with it.'
}

const KIND = { question: 'Question', report: 'To approve', default: 'Default applied', login: 'Claude login' } as const

/** The chip naming the item's kind, in step with its buttons. */
export function chipLabel(item: ButtonItem): string {
  if (isNote(item)) return 'Note'
  return buttonsFor(item).some((b) => b.label === 'Mark read') ? 'Update' : KIND[item.kind]
}
