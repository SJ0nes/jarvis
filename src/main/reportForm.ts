// The report form a lead can end a turn with: a first line `REPORT progress|done|blocked|question`, then did:, checks:, next: and ask: lines.
export type ReportState = 'progress' | 'done' | 'blocked' | 'question'

/** The trimmed value after the first line starting `ask:`; null when there is no such line. */
export function reportAsk(text: string): string | null {
  for (const l of text.split(/\r?\n/)) {
    const m = /^\s*ask:(.*)$/i.exec(l)
    if (m) return m[1].trim()
  }
  return null
}

/** The trimmed value after the first header line `<name>:` (any case); null when there is no such line. */
export function reportField(text: string, name: string): string | null {
  const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^\\s*${safe}:(.*)$`, 'i')
  for (const l of text.split(/\r?\n/)) {
    const m = re.exec(l)
    if (m) return m[1].trim()
  }
  return null
}

/** Matches a count of `words` whose number matches `n`, as "N [tests] word" or "word: N". An exit status, a part of a
 * longer token, or a number before a word whose own non-zero count follows it ("todo 0 fail 3") is not a count. */
function countOf(words: string, n: string): RegExp {
  const before = String.raw`(?<=^|[\s(\[;,|])(?<!\d,)(?<!\b(?:exit|status|code)\b[\s:=(]*)`
  const numberFirst = String.raw`${before}(${n})\s+(?:tests?\s+)?(?:${words})\b(?!\s*[:=]\s*\d)(?![\s(]*(?=\d)[\d.,]*[1-9])`
  const wordFirst = String.raw`(?<!\d\s*(?:tests?\s*)?)\b(?:${words})\s*[:=]\s*(${n})(?=$|[;)\]|]|,(?!\d)|\.(?:\s|$))`
  return new RegExp(`${numberFirst}|${wordFirst}`, 'gi')
}
const ZERO_COUNT = countOf(String.raw`fail|failed|failing|failures?|skips?|skipped|errors?|cancell?ed`, '0')
const SKIP_COUNT = countOf('skips?|skipped', String.raw`[1-9]\d*`)
const FAIL_WORD = /\bfail\w*/i
// Only forms of cancel count, so a test named cancel_queued or cancelQueued is no bad news.
const BAD_WORD = /\b(not|no|didn'?t|never|skip\w*|error\w*|cancel(?:s|l?ed|l?ing|l?ations?)?|broken)\b/i
const PASS_WORD = /\b(pass|passed|passes|passing|ok|green|exit 0)\b/i

/** Whether a `checks:` line says the checks passed. Fails closed: it needs a pass word and, zero counts aside, no fail word. */
export function checksPassed(line: string | null): { ok: true } | { ok: false; why: string } {
  const t = (line ?? '').trim()
  if (!t) return { ok: false, why: 'the report has no checks line' }
  if (/^(none|n\/a|na|not run|no checks?)\b/i.test(t)) return { ok: false, why: `the checks line says "${t.slice(0, 60)}"` }
  const rest = t.replace(ZERO_COUNT, ' ')
  const skipped: string[] = []
  const unskipped = rest.replace(SKIP_COUNT, (_m, a?: string, b?: string) => {
    const n = (a ?? b)!
    skipped.push(`${n} ${n === '1' ? 'was' : 'were'} skipped`)
    return ' '
  })
  if (skipped.length && !FAIL_WORD.test(unskipped) && !BAD_WORD.test(unskipped) && PASS_WORD.test(unskipped)) {
    return { ok: false, why: `the checks line says they passed and reports nothing failed, but ${skipped.join(', ')}; check which tests were skipped and why: "${t.slice(0, 100)}"` }
  }
  if (FAIL_WORD.test(rest)) return { ok: false, why: `the checks line mentions a failure: "${t.slice(0, 100)}"` }
  if (BAD_WORD.test(rest)) return { ok: false, why: `the checks line has a negation, skip, cancel or error: "${t.slice(0, 100)}"` }
  if (!PASS_WORD.test(rest)) return { ok: false, why: `the checks line does not say they passed: "${t.slice(0, 100)}"` }
  return { ok: true }
}

/** The state named on the first non-empty line of a lead's final text; null when the text is not in the form. */
export function reportState(text: string): ReportState | null {
  const first = text.split(/\r?\n/).find((l) => l.trim())
  const m = first ? /^REPORT\s+(progress|done|blocked|question)\b/i.exec(first.trim()) : null
  return m ? (m[1].toLowerCase() as ReportState) : null
}
