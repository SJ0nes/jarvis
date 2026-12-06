// Reads a Claude Code transcript (~/.claude/projects/<folder>/<session>.jsonl) compactly, so the Director sees a
// lead's latest answers without its whole conversation.
import { existsSync, readFileSync } from 'node:fs'

export interface TurnUsage {
  newToCache: number
  readFromCache: number
  input: number
  output: number
}

interface Entry {
  type?: string
  subtype?: string
  uuid?: string
  isMeta?: boolean
  attachment?: { type?: string }
  message?: { id?: string; content?: unknown; usage?: Record<string, number> }
}

function entries(file: string): Entry[] {
  if (!existsSync(file)) return []
  const out: Entry[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* a half-written last line */
    }
  }
  return out
}

/** The last assistant text reply with the id of its transcript entry, so the same words said twice are two replies. */
export function lastReplyEntry(file: string): { key: string; text: string } | null {
  let last: { key: string; text: string } | null = null
  for (const e of entries(file)) {
    if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue
    const t = (e.message!.content as { type?: string; text?: string }[])
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text!.trim())
      .join('\n')
    const key = String((e as { uuid?: string }).uuid ?? e.message?.id ?? '')
    if (t && key) last = { key, text: t }
  }
  return last
}

export interface CompletedTurn {
  key: string
  prompts: number
  reply: { key: string; text: string } | null
}

function isRealPrompt(e: Entry): boolean {
  if (e.type !== 'user' || e.isMeta) return false
  const c = e.message?.content
  if (typeof c === 'string') return !c.startsWith('[Request interrupted by user')
  if (!Array.isArray(c)) return false
  if (c.some((p) => (p as { type?: string })?.type === 'tool_result')) return false
  return !c.some((p) => String((p as { text?: string })?.text ?? '').startsWith('[Request interrupted by user'))
}

/**
 * Every completed turn in file order. A turn starts at a real prompt, takes one more prompt for each queued message
 * folded into it, and ends at its turn_duration marker, which Claude Code writes after the turn's final text (the Stop
 * hook fires before that text is written, so the marker is the only safe sign that the text is there).
 */
export function completedTurns(file: string): CompletedTurn[] {
  const out: CompletedTurn[] = []
  let cur: { uuid: string; prompts: number; reply: { key: string; text: string } | null } | null = null
  for (const e of entries(file)) {
    if (isRealPrompt(e)) {
      // A prompt while a turn is still open (interrupted, no marker): that turn is over, so its sends are still taken.
      if (cur) out.push({ key: cur.uuid + ':open', prompts: cur.prompts, reply: cur.reply })
      cur = { uuid: String(e.uuid ?? ''), prompts: 1, reply: null }
    } else if (!cur) {
      continue
    } else if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
      cur.prompts++
    } else if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      const t = (e.message!.content as { type?: string; text?: string }[])
        .filter((c) => c.type === 'text' && c.text)
        .map((c) => c.text!.trim())
        .join('\n')
      const key = String(e.uuid ?? e.message?.id ?? '')
      if (t && key) cur.reply = { key, text: t }
    } else if (e.type === 'system' && e.subtype === 'turn_duration' && e.uuid) {
      out.push({ key: e.uuid, prompts: cur.prompts, reply: cur.reply })
      cur = null
    }
  }
  return out
}

/** Whether the last real prompt has no turn_duration marker after it yet: a turn is running, or its marker is late. */
export function hasOpenTurn(file: string): boolean {
  let open = false
  for (const e of entries(file)) {
    if (isRealPrompt(e)) open = true
    else if (open && e.type === 'system' && e.subtype === 'turn_duration' && e.uuid) open = false
  }
  return open
}

/**
 * The final text of the turn that ended at `ended`, or null when that cannot be shown: the last assistant record must
 * be text marked `end_turn`, written just before then, with no prompt, tool result or queued message after it. Not the
 * turn_duration marker: it waits for every Stop hook, which in some projects takes minutes.
 */
export function finalText(file: string, ended: number): string | null {
  let last: { id?: string; at: number; text: string } | null = null
  for (const e of entries(file) as (Entry & { timestamp?: string; isSidechain?: boolean; message?: { stop_reason?: string } })[]) {
    if (e.isSidechain) continue
    if (e.type === 'user' || (e.type === 'attachment' && e.attachment?.type === 'queued_command')) last = null
    if (e.type !== 'assistant') continue
    const t = (Array.isArray(e.message?.content) ? (e.message.content as { type?: string; text?: string }[]) : [])
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text!.trim())
      .join('\n')
    const id = e.message?.id
    // One message may be logged as several records, a content block each.
    last = t && e.message?.stop_reason === 'end_turn' ? { id, at: Date.parse(e.timestamp ?? ''), text: last && id && last.id === id ? `${last.text}\n${t}` : t } : null
  }
  // The Stop hook follows the final text within seconds; an older one belongs to an earlier turn.
  return last && last.at >= ended - 15_000 ? last.text : null
}

/** The last `n` assistant text replies, each cut to `maxChars`. */
export function lastReplies(file: string, n = 3, maxChars = 1500): string[] {
  const texts: string[] = []
  for (const e of entries(file)) {
    if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue
    const t = (e.message!.content as { type?: string; text?: string }[])
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text!.trim())
      .join('\n')
    if (t) texts.push(t.length > maxChars ? t.slice(0, maxChars) + ' [cut]' : t)
  }
  return texts.slice(-n)
}

/** The most of a lead's reply that read_lead shows in one part. */
export const LEAD_PART_CHARS = 20_000

/**
 * Splits text into parts of at most `size` characters that join back to the text exactly. A cut goes after the last
 * newline, else the last sentence end, else the last whitespace, in the window's second half; else at `size`.
 */
export function replyParts(text: string, size = LEAD_PART_CHARS): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > size) {
    const win = rest.slice(0, size)
    const half = Math.ceil(size / 2)
    let cut = 0
    const nl = win.lastIndexOf('\n')
    if (nl + 1 >= half) cut = nl + 1
    if (!cut) {
      for (const m of win.matchAll(/[.!?] /g)) if (m.index + 2 >= half) cut = m.index + 2
    }
    if (!cut) {
      for (let i = size - 1; i >= half - 1; i--) {
        if (/\s/.test(win[i])) {
          cut = i + 1
          break
        }
      }
    }
    if (!cut) cut = size
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  parts.push(rest)
  return parts
}

/** What read_lead returns for replies (oldest first): each whole up to one part, the rest said and read in parts. */
export function leadReplyText(replies: string[], part?: number, size = LEAD_PART_CHARS): string {
  if (replies.length === 0) return '(no reply yet)'
  if (part === undefined) {
    return replies
      .map((r, i) => {
        const parts = replyParts(r, size)
        if (parts.length === 1) return r
        const left = r.length - parts[0].length
        const how = i === replies.length - 1 ? 'read_lead with part=2 reads on' : 'only the newest reply can be read in parts'
        return `${parts[0]}\n[part 1 of ${parts.length}: ${left} more characters not shown; ${how}]`
      })
      .join('\n---\n')
  }
  const newest = replies[replies.length - 1]
  const parts = replyParts(newest, size)
  if (part > parts.length) return `The last reply has only ${parts.length} part(s).`
  const shown = parts.slice(0, part).reduce((n, p) => n + p.length, 0)
  const tail = part < parts.length ? `\n[${newest.length - shown} more characters; read_lead with part=${part + 1} reads on]` : '\n[end of the last reply]'
  return `[part ${part} of ${parts.length} of the last reply]\n${parts[part - 1]}${tail}`
}

/** Token use per model call, one entry per API message (a streamed message is logged several times). */
export function turnUsage(file: string): TurnUsage[] {
  const seen = new Map<string, TurnUsage>()
  for (const e of entries(file)) {
    const u = e.message?.usage
    if (e.type !== 'assistant' || !u || !e.message?.id) continue
    seen.set(e.message.id, {
      newToCache: u.cache_creation_input_tokens ?? 0,
      readFromCache: u.cache_read_input_tokens ?? 0,
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0
    })
  }
  return [...seen.values()]
}

/**
 * The completed turns not yet read, oldest first. With nothing read yet, or when the last one read is no longer in
 * the transcript (a new session file), only the newest counts, so old replies are never spoken again.
 */
export function newTurns(turns: CompletedTurn[], lastKey: string | undefined): CompletedTurn[] {
  const seen = lastKey === undefined ? -1 : turns.findIndex((t) => t.key === lastKey)
  return seen < 0 ? turns.slice(-1) : turns.slice(seen + 1)
}
