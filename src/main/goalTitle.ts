/** Short form of a sentence for a list: whitespace collapsed, cut at about 140 characters. */
export function clip(text: string): string {
  const s = text.replace(/\s+/g, ' ').trim()
  if (s.length <= 140) return s
  const cut = s.lastIndexOf(' ', 137)
  return `${s.slice(0, cut > 60 ? cut : 137).replace(/[,;:]$/, '')}…`
}

// A sentence that only carries state over from the previous task.
const CARRY_OVER: RegExp[] = [
  /^your (goal|task) (is|has been|was) (widened|replaced|redirected|narrowed|changed)\b/i,
  /^everything\b[^.]*\b(stays?|as it is|as committed)\b/i,
  /^keep (everything|what you have done)\b/i,
  /^the [^.]{0,60}\b(is|are) (finished|done|complete)\b[^.]*\b(recorded|stays?|as committed)\b/i,
  /^(parts?|jobs?|items?|tasks?|steps?)\b[^.]*\b(is|are) unchanged\b/i,
  /^(budget\s*(:|is\b|of\b)|estimate\s*:)/i,
  /^new (goal|task|job)\b\s*(\([^)]*\))?\s*[.:]?$/i,
  /^\(\d+\)/ // a numbered fragment left over from splitting a carry-over sentence at ";"
]

// "New goal from Jarvis (replaces the last one): " and "New goal, " lead-ins to strip.
const LEAD_IN = /^new (?:goal|task|job)(?:\s+from [^:(),.]*)?(?:\s*\([^)]*\))?\s*[:,]\s*/i

const upFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

/** What the task is, for a list: the first sentence of the goal that is not carry-over notes. */
export function goalTitle(goal: string): string {
  const pieces = goal.split(/(?<=[.!?])\s+|;\s*/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
  for (const p of pieces) {
    if (CARRY_OVER.some((re) => re.test(p))) continue
    const rest = upFirst(p.replace(LEAD_IN, '').trim())
    if (rest && !CARRY_OVER.some((re) => re.test(rest))) return clip(rest)
  }
  return clip(pieces[0] ?? '')
}
