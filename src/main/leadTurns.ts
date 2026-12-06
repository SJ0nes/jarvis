// A lead's finished turns: what is kept to read later, what may need the user, and holding that until the Director has
// had a chance to settle it. Pure: no files or timers; time is passed in.
import { similar, spokenQuestion } from './spoken.ts'

export const REPORT_MAX = 20_000
export const REPORTS_PER_PROJECT = 5
export const LEAD_HOLD_MS = 10 * 60_000

export interface StoredReport { at: number; project: string; lead: string; text: string }

/** Adds a report (a repeat of the lead's latest is ignored) and keeps the last few per project. */
export function addReport(list: StoredReport[], r: StoredReport, keep = REPORTS_PER_PROJECT): StoredReport[] {
  if (list.filter((x) => x.lead === r.lead).sort((a, b) => b.at - a.at)[0]?.text === r.text) return list
  const all = [...list, r].sort((a, b) => a.at - b.at)
  return all.filter((x, i) => all.slice(i + 1).filter((y) => y.project === x.project).length < keep)
}

export const reportsFor = (list: StoredReport[], project: string): { at: number; text: string }[] =>
  list.filter((r) => r.project === project).sort((a, b) => b.at - a.at).map((r) => ({ at: r.at, text: r.text }))

const WAITING =
  /\b(?:waiting (?:for|on) (?:you|your|the user|approval|confirmation|permission|an? (?:answer|decision|go[- ]ahead|reply))|(?:awaiting|pending) (?:your |the user'?s? )?(?:approval|go[- ]ahead|confirmation|decision|answer)|(?:need|needs|require|requires) (?:your|the user'?s?|an?) (?:approval|go[- ]ahead|ok|okay|permission|decision|confirmation|input|answer)|(?:approval|go[- ]ahead|permission|confirmation) (?:is )?(?:needed|required)|please (?:approve|confirm|decide|choose|advise)|let me know (?:which|whether|how you|if you (?:approve|agree))|tell me (?:which|whether|if)|once you(?:'ve)? (?:approve|confirm|say|decide)|say the word)\b/i

const sentencesOf = (t: string): string[] =>
  t.split(/\n+|(?<=[.!?])\s+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)

export interface UserNeed { asked: string; refused: string[] }

/** Whether a lead's finished turn holds something the user may have to act on. A false hit costs little; a miss loses it. */
export function mayNeedUser(reply: string, refusals: { what: string }[] = []): UserNeed | null {
  const found = spokenQuestion(reply)
  const parts: string[] = found ? [found.question] : []
  for (const s of sentencesOf(reply)) {
    if (!(/\?["”')\]*_`]*$/.test(s) || WAITING.test(s))) continue
    if (!parts.some((p) => p.includes(s))) parts.push(s)
  }
  const refused = [...new Set(refusals.map((r) => r.what))]
  return parts.length || refused.length ? { asked: parts.join(' '), refused } : null
}

export function needItem(project: string, need: UserNeed, reply: string): { summary: string; question: string; detail: string } {
  const refused = need.refused.length ? `The guard refused: ${need.refused.join('; ')}` : ''
  return {
    summary: need.asked ? `The ${project} lead is waiting on an answer.` : `The ${project} lead was stopped by the guard.`,
    question: [need.asked, refused].filter(Boolean).join(' '),
    detail: reply || 'n/a (the lead left no reply)'
  }
}

export interface Held { lead: string; project: string; taskId?: string; need: UserNeed; reply: string; refusals?: { key: string; what: string }[]; report?: string }

const sameNeed = (a: UserNeed, b: UserNeed): boolean =>
  (a.asked === b.asked || similar(a.asked, b.asked)) && a.refused.every((r) => b.refused.includes(r))

/** One held entry per lead: cleared when the Director deals with it, filed after `ms`, on release or on flush. */
export function createLeadHolds(o: { file: (h: Held) => void; now: () => number; ms?: number }) {
  const ms = o.ms ?? LEAD_HOLD_MS
  const held = new Map<string, Held & { at: number }>()
  const release = (lead: string): void => {
    const h = held.get(lead)
    if (!h) return
    held.delete(lead)
    o.file(h)
  }
  /** Keeps what is left of a held entry (with its clock), or drops it once nothing is. */
  const keep = (h: Held & { at: number }): void => {
    if (h.need.asked || h.need.refused.length) held.set(h.lead, h)
    else held.delete(h.lead)
  }
  return {
    put(h: Held): void {
      const old = held.get(h.lead)
      const same = !!old && sameNeed(old.need, h.need)
      if (old && !same) o.file(old)
      // The same ask again keeps its clock, so a lead repeating itself cannot put it off for ever.
      held.set(h.lead, { ...h, at: old && same ? old.at : o.now() })
    },
    clear(lead: string): void {
      held.delete(lead)
    },
    /** The Director asked about these refused actions: only they are dealt with; a question stays held. */
    clearRefusals(lead: string, keys: string[]): void {
      const h = held.get(lead)
      if (!h) return
      const left = (h.refusals ?? []).filter((r) => !keys.includes(r.key))
      const gone = new Set((h.refusals ?? []).filter((r) => keys.includes(r.key)).map((r) => r.what))
      for (const r of left) gone.delete(r.what)
      keep({ ...h, refusals: left, need: { ...h.need, refused: h.need.refused.filter((w) => !gone.has(w)) } })
    },
    /** The Director asked the user something in this project: only a held question like it is dealt with. */
    clearQuestion(project: string, question: string): void {
      for (const h of [...held.values()])
        if (h.project.toLowerCase() === project.trim().toLowerCase() && similar(h.need.asked, question)) keep({ ...h, need: { ...h.need, asked: '' } })
    },
    /** The lead's task closed: a plain question is settled; a refusal or a wait for approval still reaches the user. */
    close(lead: string): void {
      const h = held.get(lead)
      if (h && (h.need.refused.length || WAITING.test(h.need.asked))) release(lead)
      else held.delete(lead)
    },
    release,
    tick(now: number = o.now()): void {
      for (const [lead, h] of [...held]) if (now - h.at >= ms) release(lead)
    },
    flush(): void {
      for (const lead of [...held.keys()]) release(lead)
    }
  }
}

interface SavedItem {
  kind?: string
  from?: string
  question?: string
  project?: string | null
  askedAt?: number
  options?: string[]
}

/** Lead turn reports saved in an older inbox move to the report store; one that asks something stays, as a question. */
export function migrateInbox<T extends SavedItem>(items: T[]): { inbox: (T & { summary?: string; detail?: string })[]; reports: StoredReport[] } {
  const inbox: (T & { summary?: string; detail?: string })[] = []
  const reports: StoredReport[] = []
  for (const q of items) {
    if (!(q?.kind === 'report' && q.from?.startsWith('lead-') && q.question)) {
      inbox.push(q)
      continue
    }
    const project = q.project ?? q.from.slice(5)
    reports.push({ at: q.askedAt ?? 0, project, lead: q.from, text: q.question })
    const need = mayNeedUser(q.question)
    if (need) inbox.push({ ...q, ...needItem(project, need, q.question), kind: 'question', options: [] })
  }
  return { inbox, reports }
}
