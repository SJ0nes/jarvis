// A lead's time against its task's estimate and budget, for the slim bar in the Sessions pop-up. All whole minutes.

/** unsent: the task's goal is not typed yet, so no time counts against it. */
export type LeadTimeInput = { used: number; estimate: number; budget: number; unsent?: boolean } | null

export type LeadTime =
  | { na: string }
  | {
      label: string
      state: 'ok' | 'over' | 'over-budget'
      /** used / estimate; may pass 100. */
      percent: number
      left: number
      over: number
      /** Places on the bar, as percentages of its scale: the estimate, or the time used once that is longer. */
      fill: number
      estimateAt: number | null
      budgetAt: number | null
    }

export function leadTime(time: LeadTimeInput | undefined): LeadTime {
  if (!time) return { na: 'n/a: no open task' }
  if (time.unsent) return { na: 'n/a: new goal not sent yet' }
  const { used, estimate, budget } = time
  if (!Number.isFinite(estimate) || estimate <= 0) return { na: 'n/a: no estimate for this task' }
  if (!Number.isFinite(used) || used < 0) return { na: 'n/a: time used unknown' }
  const pastBudget = Number.isFinite(budget) && budget > 0 && used > budget
  const left = Math.max(0, estimate - used)
  const over = Math.max(0, used - estimate)
  const scale = Math.max(estimate, used)
  const at = (minutes: number): number => (minutes / scale) * 100
  return {
    label: `${used} of ${estimate} min, ${over ? `${over} over estimate` : `${left} left`}${pastBudget ? `, past ${budget} min budget` : ''}`,
    state: pastBudget ? 'over-budget' : over ? 'over' : 'ok',
    percent: (used / estimate) * 100,
    left,
    over,
    fill: at(used),
    estimateAt: over ? at(estimate) : null,
    budgetAt: pastBudget ? at(budget) : null,
  }
}
