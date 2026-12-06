// The test a task the Director adds to a run must pass, and the cap on all added work. No I/O.
import type { RunTask } from './run.ts'

export const ADDED_LABEL = 'added by the Director'

/** Why a task may be added: removes a known fault; closes a gap a lead reported; a later planned task needs it; measurably improves something the user named. */
const PASSING = ['fault', 'gap', 'needed', 'improvement'] as const
const FAILING = { restyle: 'restyling', rereview: 're-reviewing reviewed work', docs: 'docs nobody asked for' } as const
export const KINDS = [...PASSING, 'restyle', 'rereview', 'docs'] as const

/** What an added task says for itself. */
export const ADDED_FIELDS = ['reason', 'benefit', 'finishTest', 'serves', 'kind'] as const

const plain = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim()

/** Words that alone name nobody and nothing. */
const EMPTY = new Set('a all an and any are as at be by can for from has have in into is it its more not of on one or our so some than that the their them then there these they this those to up was we what when which will with you your'.split(' '))

/** Whether the words appear, as whole words, in the goal or in one worthwhile example, and say more than filler. */
function named(words: string, entries: string[]): boolean {
  const find = plain(words)
  if (find.length < 3 || find.split(/[^\p{L}\p{N}]+/u).every((w) => !w || EMPTY.has(w))) return false
  const whole = new RegExp(`(?<![\\p{L}\\p{N}])${find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u')
  return entries.some((e) => whole.test(plain(e)))
}

/** Why a project's added tasks are refused, or null. */
export function refusedAdded(goal: string, worthwhile: string[], tasks: RunTask[]): string | null {
  const plan = tasks.reduce((sum, t) => sum + (t.approvedBy === 'user' ? t.tokens : 0), 0)
  let added = 0
  for (const t of tasks) {
    if (t.approvedBy !== 'director') continue
    const wrong = (why: string): string => `task ${t.id}: ${ADDED_LABEL}, but ${why}`
    const missing = ADDED_FIELDS.filter((f) => !t[f]?.trim())
    if (missing.length) return wrong(`it is missing ${missing.join(', ')}.`)
    const kind = t.kind!
    if (Object.hasOwn(FAILING, kind)) return wrong(`${FAILING[kind as keyof typeof FAILING]} is not worthwhile.`)
    if (!(PASSING as readonly string[]).includes(kind)) return wrong(`kind must be one of ${PASSING.join(', ')}.`)
    if (!named(t.serves!, [goal, ...worthwhile])) return wrong('there is no named beneficiary in the directive: serves must be words from the goal or a worthwhile example.')
    added += t.tokens
    if (added * 5 > plan) return wrong(`added work reaches ${added} tokens, over 20% of the ${plan} tokens in the tasks the user agreed.`)
  }
  return null
}
