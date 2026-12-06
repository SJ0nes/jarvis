// Walking a deep review's findings one at a time with the Director. The user marks the ones to act on; nothing is
// picked for the user, and a finding left open or skipped produces nothing.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { na } from './debrief.ts'
import { writeAtomic } from './scorecardWeek.ts'
import type { DeepRecord, Finding, PickResult } from './reviewTypes.ts'
import type { TodoAdd } from './todoTools.ts'

const dirOf = (dataDir: string): string => join(dataDir, 'reviews', 'deep')
const pad = (n: number): string => String(n).padStart(2, '0')
const when = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const readRecord = (file: string): DeepRecord | string => {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as DeepRecord
    if (!r || !Array.isArray(r.findings) || typeof r.at !== 'number') return na('review-unreadable', `${file} is not a deep review record`)
    return r
  } catch (e) {
    return na('review-unreadable', `${file} could not be read (${e instanceof Error ? e.message : String(e)})`)
  }
}

/** The named span's record, or the newest by `at`; n/a text when there is none or it cannot be read. */
export function loadRecord(dataDir: string, span?: string): DeepRecord | string {
  const dir = dirOf(dataDir)
  if (span !== undefined && span !== '') {
    if (!/^[-0-9.]+$/.test(span)) return na('review-span', `"${span}" is not a day or a "from..to" span`)
    const file = join(dir, `${span}.json`)
    return existsSync(file) ? readRecord(file) : na('review-missing', `no deep review for ${span}`)
  }
  let names: string[]
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'))
  } catch {
    return na('review-missing', 'no deep review has been run yet')
  }
  let best: DeepRecord | null = null
  let problem: string | null = null
  for (const n of names) {
    const r = readRecord(join(dir, n))
    if (typeof r === 'string') problem = r
    else if (!best || r.at > best.at) best = r
  }
  return best ?? problem ?? na('review-missing', 'no deep review has been run yet')
}

export function saveRecord(dataDir: string, rec: DeepRecord): void {
  writeAtomic(join(dirOf(dataDir), `${rec.span}.json`), JSON.stringify(rec, null, 2))
}

const num = (v: number | string, unit: string): string => (typeof v === 'number' ? (unit === 'tokens' ? (v < 1000 ? `${v} tokens` : `${Math.round(v / 1000)}k tokens`) : `${v} min`) : v)

export function formatFinding(f: Finding, index: number, total: number): string {
  return (
    `Finding ${index} of ${total} (${f.id}, ${f.session}, ${when(f.t)}): ${f.what}. Quote: '${f.quote}'. ` +
    `Cost: ${num(f.cost.tokens, 'tokens')}, ${num(f.cost.minutes, 'min')}. Why: ${f.cause}. Instead: ${f.improvement}. Mark: ${f.mark}. ` +
    `To mark it: todo, task (name a project) or skip.`
  )
}

export function openFinding(rec: DeepRecord, which: string): string {
  const total = rec.findings.length
  const w = which.trim()
  const i = w.toLowerCase() === 'next' ? rec.findings.findIndex((f) => f.mark === 'open') : rec.findings.findIndex((f) => f.id === w)
  if (i < 0) return w.toLowerCase() === 'next' ? `No open findings left in the review of ${rec.span}.` : `No finding "${w}" in the review of ${rec.span}.`
  return formatFinding(rec.findings[i], i + 1, total)
}

const err = (rec: DeepRecord, why: string): { rec: DeepRecord; result: PickResult } => ({ rec, result: { kind: 'error', why } })
const leadProject = (session: string): string | undefined => (session.startsWith('lead:') ? session.slice(5) || undefined : undefined)
const evidence = (f: Finding): string => `Seen: ${f.session} ${when(f.t)}: ${f.quote}`

export function pickFinding(
  rec: DeepRecord,
  id: string,
  as: 'todo' | 'task' | 'skip',
  project: string | undefined,
  todoAdd: (a: TodoAdd) => string,
): { rec: DeepRecord; result: PickResult } {
  const i = rec.findings.findIndex((f) => f.id === id.trim())
  if (i < 0) return err(rec, `No finding "${id}" in the review of ${rec.span}.`)
  const f = rec.findings[i]
  if (f.mark !== 'open') return err(rec, `${f.id} is already marked ${f.mark}; it was not changed.`)
  const proj = project?.trim() || leadProject(f.session)
  const marked = (mark: Finding['mark']): DeepRecord => ({ ...rec, findings: rec.findings.map((x, j) => (j === i ? { ...x, mark } : x)) })
  if (as === 'skip') return { rec: marked('skip'), result: { kind: 'skip' } }
  if (!proj) return err(rec, `${f.id} is not from a lead's session, so say which project this ${as} is for.`)
  if (as === 'todo') {
    const added = todoAdd({ project: proj, text: `${f.improvement} ${evidence(f)}`, userAsked: true })
    return { rec: marked('todo'), result: { kind: 'todo', added } }
  }
  const goal = `${f.improvement} Evidence from a deep review (${f.id}, ${f.what}): ${evidence(f)}`
  return { rec: marked('task'), result: { kind: 'task', project: proj, goal } }
}

export function formatPick(r: PickResult): string {
  if (r.kind === 'error') return `Not marked: ${r.why}`
  if (r.kind === 'skip') return 'Skipped. Nothing was added or started.'
  if (r.kind === 'todo') return `Marked todo. ${r.added}`
  return (
    `Marked task for ${r.project}. Nothing was started yet: queue it with queue_lead, choosing the model, effort and estimate. ` +
    `Goal for the lead: ${r.goal}`
  )
}
