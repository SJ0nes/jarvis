// What the main screen says about the morning brief while it is written and after. Times and reasons are the real
// ones; there is no progress bar because the session gives no figure to base one on.
import type { BriefRun } from './api'

const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** The line, the dot colour (the lead status colours) and a longer hover text. */
export function briefLine(r: BriefRun): { text: string; tone: 'working' | 'done' | 'failed'; detail: string } {
  const name = r.title.toLowerCase()
  if (r.state === 'running')
    return { text: `Writing the ${name}, started ${clock(r.startedAt)}`, tone: 'working', detail: 'It takes a few minutes. It will be said and filed in the inbox when it is ready.' }
  if (r.state === 'done')
    return { text: `${r.title} written at ${clock(r.endedAt ?? r.startedAt)}, in your inbox`, tone: 'done', detail: `Started ${clock(r.startedAt)}.` }
  return { text: `${r.title} failed at ${clock(r.endedAt ?? r.startedAt)}: ${r.why ?? 'no reason was given'}`, tone: 'failed', detail: `Started ${clock(r.startedAt)}. A note is in your inbox.` }
}
