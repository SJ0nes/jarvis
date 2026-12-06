// The one shape every inbox item is shown in. Pure, so it is tested. Items filed before summary, recommendation and
// detail existed (and those filed by code) get their words from the kind and the question. Nothing is cut mid-sentence.

import { isNote, type ButtonItem } from './inboxButtons.ts'

export interface ShapeItem extends ButtonItem {
  project: string | null
  summary?: string | null
  recommendation?: string | null
  detail?: string | null
}

export interface ItemShape {
  project: string
  /** What the item is, in one plain sentence. */
  what: string
  /** What is being asked: whole sentences only. */
  asked: string
  recommendation: string | null
  detail: string | null
  /** True when the detail is shown without a click: on an approval it says what a yes lets run. */
  inline: boolean
}

const LONG = 300
// A sentence end, a blank line, or the next list line. Abbreviations and list numbers do not end a sentence.
const BREAK = /(?<=[.!?]|[.!?]["'”’)\]])(?<!\b(?:e\.g|i\.e|vs|cf|etc)\.)(?<!(?:^|\n)[ \t]*\d+\.)\s+|\n\s*\n|\n(?=\s*(?:[-*•]|\d+[.)])\s)/i

const sentences = (text: string): string[] => text.split(BREAK).map((s) => s.trim()).filter(Boolean)

export const firstSentence = (text: string): string => sentences(text)[0] ?? ''

/** The sentences that ask something; with none, as many opening sentences as fit (at least one). */
function shortened(text: string): string {
  const all = sentences(text)
  const asking = all.filter((s) => /\?["'”’)\]*_`]*$/.test(s))
  if (asking.length) return asking.join(' ')
  let out = all[0] ?? text
  for (const s of all.slice(1)) {
    if (out.length + s.length + 1 > LONG) break
    out += ` ${s}`
  }
  return out
}

function kindSentence(item: ShapeItem): string {
  if (item.approval) return item.items?.length ? 'Guarded actions are waiting for your yes or no.' : 'A guarded action is waiting for your yes or no.'
  if (item.overturnable) return 'What Jarvis did on its own while you were away.'
  if (item.kind === 'default') return 'A default answer went ahead without you.'
  if (item.kind === 'report') {
    if (item.from === 'brief') return 'Your latest brief.'
    if (item.from === 'posts') return 'A new post to look at.'
    if (item.from === 'brief-missed') return 'A brief was missed.'
    if (item.from === 'brief-rules') return 'New brief rules are suggested.'
    return 'A report is waiting for your approval.'
  }
  if (item.kind === 'login') {
    if (item.from === 'login-resume') return 'Leads stopped by the Claude login are waiting to be resumed.'
    if (item.from === 'login-expiry') return 'The Claude login is about to expire.'
    return 'The Claude login has stopped working.'
  }
  return isNote(item) ? 'A note for you, with nothing to decide.' : 'A question for you.'
}

export function itemShape(item: ShapeItem): ItemShape {
  const full = item.question.trim()
  const given = item.detail?.trim() || null
  let asked = full
  let rest: string | null = null
  if (item.from === 'brief') {
    const [head, ...body] = full.split('\n\n')
    asked = head
    rest = body.join('\n\n') || null
  } else if (!item.approval && full.length > LONG) {
    // An approval is never shortened: what a yes lets run stays in sight.
    asked = shortened(full)
    if (asked !== full) rest = full
  }
  return {
    project: item.project || 'general',
    what: item.summary?.trim() || kindSentence(item),
    asked,
    recommendation: item.recommendation?.trim() || null,
    detail: [given, rest].filter(Boolean).join('\n\n') || null,
    inline: !!item.approval
  }
}
