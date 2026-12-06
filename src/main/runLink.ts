// Linking a lead's task to a run agreement task, so closing the task marks the run task. Pure: the core passes the lookups.

export interface RunLinkDeps {
  /** Null when the run task may be started now; otherwise why not. */
  startable: (project: string, taskId: string) => string | null
  /** The id of a running lead already holding this run task; null when none. */
  heldBy: (project: string, taskId: string) => string | null
}

/** The run task to put on a new lead task: `{}` for none, or the refusal text. */
export function linkRunTask(d: RunLinkDeps, project: string, runTask: string | undefined): { runTask?: string } | { error: string } {
  if (runTask === undefined) return {}
  const id = runTask.trim()
  const why = d.startable(project, id)
  if (why) return { error: `Not started: run task ${id} cannot be started: ${why}` }
  const holder = d.heldBy(project, id)
  if (holder) return { error: `Not started: run task ${id} is already held by ${holder}.` }
  return { runTask: id }
}

/** What closing a task does to its run task: only done and failed mark it; any other end leaves it open to start again. */
export function runOutcomeOf(outcome: string): 'done' | 'failed' | null {
  return outcome === 'done' || outcome === 'failed' ? outcome : null
}

/** The text to append to close_task's reply: '' when there is nothing to mark. */
export function closeRunTask(mark: (project: string, taskId: string, outcome: 'done' | 'failed') => string, project: string, runTask: string | undefined, outcome: string): string {
  const o = runOutcomeOf(outcome)
  return runTask && o ? ` Run task: ${mark(project, runTask, o)}` : ''
}
