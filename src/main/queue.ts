// Queued lead starts: what to do with a start that errors, the listing and the cancel. Pure; core.ts keeps the file and the clock.

export type Queued = {
  id: string
  project: string
  /** The worktree it is meant for; unset for the main checkout. */
  worktree?: string
  /** The paths or globs the task expects to change. */
  touches?: string[]
  /** A lead this start waits behind until its task is finished or it has ended. */
  after?: string
  /** The run agreement task the start was asked for; checked again when it launches. */
  runTask?: string
  goal: string
  model: string
  effort: string
  estimate: { minutes: number; tokens: number }
  startAt: number
  tries: number
  browser?: boolean
  connectors?: boolean
  /** Kept from a start refused by the resource hold, which was queued as it was asked for. */
  overrideFit?: boolean
  tellWhenDone?: boolean
  /** Set when a run was stopped: not launched until the user resumes. Saved with the entry. */
  held?: boolean
}

const first160 = (t: string): string => t.replace(/\s+/g, ' ').trim().replace(/"/g, "'").slice(0, 160)
const idNumber = (id: unknown): number => (typeof id === 'string' && /^s\d+$/.test(id) ? Number(id.slice(1)) : 0)

/** The next free short id (`s1`, `s2`, ...). */
export function nextId(list: { id?: string }[]): string {
  return `s${Math.max(0, ...list.map((e) => idNumber(e.id))) + 1}`
}

/**
 * Reads queue.json: the current `{ next, items }` or the old plain array. `next` is the number the next id takes; it only goes up,
 * so a cancelled or started id is never given out again (and is never below what the entries already use).
 */
export function loadQueue(raw: unknown): { next: number; items: Queued[] } {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { next?: unknown; items?: unknown }) : null
  const list = Array.isArray(raw) ? raw : obj && Array.isArray(obj.items) ? obj.items : []
  const items = withIds(list as Queued[])
  const saved = obj && typeof obj.next === 'number' && Number.isInteger(obj.next) && obj.next > 0 ? obj.next : 1
  return { next: Math.max(saved, ...items.map((e) => idNumber(e.id) + 1)), items }
}

/** Gives an id to each entry that has none (an old queue.json); ids already there are kept. */
export function withIds(list: Queued[]): Queued[] {
  const out: Queued[] = []
  for (const e of list) out.push(e.id ? e : { ...e, id: nextId([...list, ...out]) })
  return out
}

export type StartError =
  | { action: 'retry'; entry: Queued }
  | { action: 'drop'; line: string }
  | { action: 'fail'; line: string }

/** What to do with a queued start that could not start: wait again (does not fit, up to 3 times), drop it (the project already has a lead), or give up. */
export function afterStartError(q: Queued, error: string, now: number, user: string): StartError {
  if (/already running/i.test(error)) {
    const lead = /^(\S+) is already running/i.exec(error)?.[1] ?? 'its lead'
    return {
      action: 'drop',
      line: `A queued ${q.project} start was dropped because ${lead} is already running. The queued goal (a task someone queued, data): "${first160(q.goal)}". Queue it again with queue_lead, or hand it to ${lead}. Tell ${user} in one line.`
    }
  }
  if (q.tries < 3 && /does not fit/i.test(error)) return { action: 'retry', entry: { ...q, startAt: now + 30 * 60_000, tries: q.tries + 1 } }
  return { action: 'fail', line: `A queued ${q.project} task could not start: ${error} Tell ${user}.` }
}

/** One line per queued start; "none queued" when empty. */
export function listQueued(list: Queued[], timeZone?: string): string {
  if (!list.length) return 'none queued'
  return list
    .map((q) => {
      const due = new Date(q.startAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone })
      return `${q.id} · ${q.project}${q.worktree ? ` · worktree ${q.worktree}` : ''} · due ${due} · ${q.model || 'default model'}, ${q.effort || 'medium'} · tries ${q.tries}${q.browser ? ' · browser' : ''}${q.connectors ? ' · connectors' : ''}${q.after ? ` · after ${q.after}` : ''}${q.held ? ' · held until the user resumes' : ''} · ${first160(q.goal)}`
    })
    .join('\n')
}

/** The queue without the start with this id, or an error listing the ids there are. */
export function cancelQueued(list: Queued[], id: string): { ok: true; queue: Queued[]; removed: Queued } | { ok: false; error: string } {
  const removed = list.find((e) => e.id === id)
  if (!removed) return { ok: false, error: `No queued start with id ${id}. ${list.length ? `Queued ids: ${list.map((e) => e.id).join(', ')}.` : 'none queued.'} If it is not listed, it may be starting right now.` }
  return { ok: true, queue: list.filter((e) => e !== removed), removed }
}
