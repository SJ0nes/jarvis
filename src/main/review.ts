// The Director's one `review` tool: the daily review, the weekly note, scorecards, one task's cost detail and the deep
// review all enter here. This file only routes; each reader is handed in. It applies nothing.
import type { DeepApi, ReviewArgs } from './reviewTypes.ts'

export interface ReviewDeps {
  daily(day?: string): string
  week(): string
  cards(f: { day?: string; project?: string; limit?: number }): string
  task(want: string): string
  deep: DeepApi | null
}

type Field = Exclude<keyof ReviewArgs, 'kind'>

/** Which arguments each kind accepts besides `kind`. */
const ALLOWED: Record<ReviewArgs['kind'], Field[]> = {
  daily: ['day'],
  week: [],
  cards: ['day', 'project', 'limit'],
  task: ['task'],
  deep: ['span', 'confirm', 'budget', 'finding', 'pick', 'project']
}

export function createReviewTool(d: ReviewDeps): (f: ReviewArgs) => string {
  return (f) => {
    const stray = (Object.keys(f) as (keyof ReviewArgs)[]).filter((k) => k !== 'kind' && f[k] !== undefined && !ALLOWED[f.kind]?.includes(k as Field))
    if (stray.length) return `review ${f.kind}: ${stray.join(', ')} ${stray.length > 1 ? 'do' : 'does'} not belong to this kind.`
    switch (f.kind) {
      case 'daily':
        return d.daily(f.day)
      case 'week':
        return d.week()
      case 'cards':
        return d.cards({ day: f.day, project: f.project, limit: f.limit })
      case 'task':
        return f.task ? d.task(f.task) : 'review task: give `task`, a lead name or a taskId.'
      case 'deep': {
        if (!d.deep) return 'n/a (NO-DEEP): the deep review is not available in this build.'
        if (f.pick) {
          if (!f.finding) return 'review deep: pick needs `finding`, the finding it marks.'
          return d.deep.pick(f.finding, f.pick, f.project, f.span)
        }
        if (f.project) return 'review deep: project only goes with pick "task".'
        if (f.finding) return d.deep.open(f.finding, f.span)
        if (f.confirm) {
          if (typeof f.budget !== 'number' || !(f.budget > 0)) return 'review deep: state the estimated cost to the user and get a token budget first, then call again with confirm and a positive budget.'
          return d.deep.start(f.span, f.budget)
        }
        if (f.budget !== undefined) return 'review deep: budget only goes with confirm true.'
        return d.deep.text(f.span)
      }
      default:
        return 'review: unknown kind.'
    }
  }
}
