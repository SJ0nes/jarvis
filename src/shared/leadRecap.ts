// A lead's recap, read from its progress file with no model call: what is done, what is still to do, what waits on the
// user. Pure, so it is tested. The file is the lead's own words: callers show them as text only.

export type SectionKind = 'waiting' | 'done' | 'next' | 'goal' | 'other'

export interface Section {
  /** Part of the note's latest dated entry: shown first. */
  latest?: boolean
  /** The note's own heading; '' for text before the first one. */
  heading: string
  kind: SectionKind
  /** The first few non-blank lines, list markers removed. */
  lines: string[]
  /** Non-blank lines not in `lines`. */
  more: number
  /** No body, or only "none", "nothing" or "n/a". */
  empty: boolean
  /** Entries still open: its top-level list items, or with no list its lines; none-lines and ticked or struck ones left out. */
  items: number
}

export type ProgressState = 'missing' | 'stale' | 'ok'
export type TaskState = 'starting' | 'working' | 'waiting' | 'idle' | 'finished' | 'paused'

export interface LeadRecap {
  state: ProgressState
  file: string | null
  updatedAt: number | null
  /** Empty unless `state` is ok. */
  sections: Section[]
}

/** The task a lead last closed, kept so a finished lead can still be read. */
export interface LastTask {
  goal: string
  estimate: { minutes: number; tokens: number }
  budget: { minutes: number; tokens: number }
  startedAt: number
  /** tokens is null when they could not be read. */
  used: { minutes: number; tokens: number | null }
  outcome: string
}

const MAX_LINE = 200

function kindOf(heading: string, name: string): SectionKind {
  const h = heading
    .replace(/[*_`]/g, '')
    .replace(/^[^\p{L}]+/u, '')
    .toLowerCase()
  const who = ['the user', ...(name.trim() ? [name.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')] : [])].join('|')
  // Waiting first: "Left for the user" is not just something left to do.
  if (new RegExp(`^(blocked|blockers?|questions?|waiting (on|for))\\b|^left for (?!(later|next|now|another|a later)\\b)|^(needs|for) (${who})(?![\\p{L}\\p{N}])`, 'u').test(h)) return 'waiting'
  if (/^(done|completed|finished|shipped)\b/.test(h)) return 'done'
  if (/^(next|left|gaps?|to[ -]?do|remaining|still to do|outstanding|what(['’]s| is) (next|left|remaining)|not checked|found(,| but)?[ -]not[ -]fixed)\b/.test(h)) return 'next'
  if (/^goal\b/.test(h)) return 'goal'
  return 'other'
}

interface Line {
  text: string
  /** Heading level, 0 for anything else (including everything inside a code fence). */
  level: number
  title: string
}

function scan(markdown: string): Line[] {
  const out: Line[] = []
  let fence = ''
  // Without the byte order mark and any YAML frontmatter.
  const body = markdown.replace(/^\uFEFF/, '').replace(/^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, '')
  for (const text of body.split(/\r?\n/)) {
    // Backticks with more backticks later on the line are an inline span, not a fence.
    const mark = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(text)?.[1]
    if (mark) {
      // The fence lines themselves are not shown.
      if (!fence) fence = mark
      else if (mark.startsWith(fence)) fence = ''
      continue
    }
    const h = fence ? null : /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(text)
    out.push({ text, level: h ? h[1].length : 0, title: h ? h[2] : '' })
  }
  return out
}

const NOTHING = /^(none|nothing|n\/a)( yet| so far)?[.!]?$/i

function countItems(body: Line[]): number {
  const text = body.filter((l) => !l.level).map((l) => l.text)
  const listed = text.flatMap((t) => {
    const m = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/.exec(t)
    return m ? [{ indent: m[1].length, text: m[2] }] : []
  })
  const top = Math.min(...listed.map((i) => i.indent))
  const items = listed.length ? listed.filter((i) => i.indent === top).map((i) => i.text) : text
  return items.map((t) => t.replace(/[*_`]/g, '').trim()).filter((t) => t && !NOTHING.test(t) && !/^(\[x\]|~~)/i.test(t)).length
}

function section(heading: string, kind: SectionKind, body: Line[]): Section {
  const all = body
    .map((l) => (l.level ? l.title : l.text.replace(/^\s*(?:[-*+]|\d+[.)])(?:\s+|$)/, '')).trim())
    .filter(Boolean)
  const empty = all.every((l) => NOTHING.test(l))
  const keep = kind === 'goal' || kind === 'other' ? 2 : 4
  const lines = all.slice(0, keep).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l))
  return { heading: heading.replace(/\*\*/g, '').replace(/:\s*$/, ''), kind, lines, more: all.length - lines.length, empty, items: countItems(body) }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const ISO_DATE = /\b(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/
const DAY_MONTH = /\b(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b(?:,?\s+(\d{4})\b)?/

/** The date a heading carries, year 0 when it names none. */
function dateOf(title: string): { year: number; day: number } | null {
  const iso = ISO_DATE.exec(title)
  if (iso) return { year: Number(iso[1]), day: Number(iso[2]) * 100 + Number(iso[3]) }
  const m = DAY_MONTH.exec(title)
  return m ? { year: Number(m[3] ?? 0), day: (MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1) * 100 + Number(m[1]) } : null
}

/** The heading of the latest dated entry, when the note is made of them: two or more dated headings of one level. */
function latestEntry(heads: Line[]): Line | null {
  for (let level = 1; level <= 6; level++) {
    const dated = heads.flatMap((head) => {
      const date = head.level === level ? dateOf(head.title) : null
      return date ? [{ head, ...date }] : []
    })
    if (dated.length < 2) continue
    // A date without a year is read in the latest year the others name.
    const year = Math.max(...dated.map((d) => d.year))
    const keys = dated.map((d) => (d.year || year) * 10000 + d.day)
    const max = Math.max(...keys)
    // Equal dates: a note that runs oldest first has its newest entry lowest.
    const at = keys[0] < keys[keys.length - 1] ? keys.lastIndexOf(max) : keys.indexOf(max)
    return dated[at].head
  }
  return null
}

/** The note cut into sections at its shallowest heading level, and at any deeper heading that can be placed; nothing
 * under a heading is ever dropped. In a note of dated entries, the latest entry's sections come first. */
export function parseSections(markdown: string, name: string): Section[] {
  const lines = scan(markdown)
  const heads = lines.filter((l) => l.level)
  const first = heads[0]
  // A lone leading "# Title" names the file. One that reads as a section ("# Blocked") stays one.
  const lone = !!first && first.level === 1 && heads.filter((l) => l.level === 1).length === 1
  const title = lone && kindOf(first.title, name) === 'other' ? first : null
  const rest = heads.filter((l) => !(lone && l === first))
  const level = rest.length ? Math.min(...rest.map((l) => l.level)) : 7
  const entry = latestEntry(heads)
  const latest: Section[] = []
  const out: Section[] = []
  let inEntry = false
  let head: Line | null = null
  let body: Line[] = []
  const flush = (): void => {
    const s = head ? section(head.title, kindOf(head.title, name), body) : body.some((l) => l.text.trim()) ? section('', 'other', body) : null
    if (s && inEntry) latest.push({ ...s, latest: true })
    else if (s) out.push(s)
    body = []
  }
  for (const l of lines) {
    if (l === title) continue
    // An entry runs to the next heading as shallow as its own.
    const bounds = !!entry && l.level > 0 && l.level <= entry.level
    if (l.level && (bounds || l.level === level || (lone && l === first) || kindOf(l.title, name) !== 'other')) {
      flush()
      head = l
      if (l === entry) inEntry = true
      else if (bounds) inEntry = false
    } else body.push(l)
  }
  flush()
  return [...latest, ...out]
}

// The only words about open work that leave the file: a heading is matched to one of these, never quoted.
const OPEN_NAMES: [RegExp, string][] = [
  [/not checked/, 'Not checked'],
  [/not[ -]fixed/, 'Found, not fixed'],
  [/next/, 'Next'],
  [/left/, 'Left'],
  [/gap/, 'Gaps'],
  [/to[ -]?do/, 'To do'],
  [/remaining|outstanding/, 'Remaining']
]

const WAITING_NAMES: [RegExp, string][] = [
  [/block/, 'Blocked'],
  [/question/, 'Questions'],
  [/(?:)/, 'Waiting']
]

/** The sections of one kind that still hold entries. In a note of dated entries, a latest entry with such a section
 * speaks for the older ones. */
export function openSections(sections: Section[], kind: 'next' | 'waiting'): Section[] {
  const all = sections.filter((s) => s.kind === kind)
  const latest = all.filter((s) => s.latest)
  return (latest.length ? latest : all).filter((s) => s.items)
}

/** "Next (3), Gaps (1)": fixed heading names and item counts only, never the file's words. */
export function headingCounts(sections: Section[]): string {
  const counts = new Map<string, number>()
  for (const s of sections) {
    const names = s.kind === 'waiting' ? WAITING_NAMES : OPEN_NAMES
    const label = names.find(([match]) => match.test(s.heading.toLowerCase()))?.[1]
    if (label && s.items) counts.set(label, (counts.get(label) ?? 0) + s.items)
  }
  return [...counts].map(([label, n]) => `${label} (${n})`).join(', ')
}

/** One line naming what a progress file still lists as open, by fixed heading names and counts only; '' when nothing. */
export function openWorkLine(markdown: string, name: string): string {
  const counts = headingCounts(openSections(parseSections(markdown, name), 'next'))
  return counts ? `Its progress file still lists work: ${counts}.` : ''
}

/** Stale = last written before the task began, so it says nothing about this task. */
export function progressState(progress: { mtimeMs: number } | null, taskStart: number | null): ProgressState {
  if (!progress) return 'missing'
  return taskStart !== null && progress.mtimeMs < taskStart ? 'stale' : 'ok'
}

export function taskState(lead: { status: string; paused: boolean; hasTask: boolean; closed: boolean }): TaskState {
  if (lead.status === 'starting') return 'starting'
  // Before paused: closing a task does not clear the pause.
  if (!lead.hasTask && lead.closed) return 'finished'
  if (lead.status === 'needs') return 'waiting'
  if (lead.paused) return 'paused'
  return lead.status === 'working' ? 'working' : 'idle'
}
