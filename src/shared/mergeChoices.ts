// The three fixed answers to a merge_lead question. Only the user's own answer equal to one of the first two merges;
// anything else (a bare yes, a comment, a Discord reply) merges nothing.
export const MERGE_REMOVE = 'Merge and remove the worktree'
export const MERGE_KEEP = 'Merge, keep the worktree'
export const MERGE_NO = 'No'
export const MERGE_CHOICES = [MERGE_REMOVE, MERGE_KEEP, MERGE_NO] as const

/** Which merge the answer asks for: only an exact label, from the user, counts. */
export function mergeChoice(text: string, byUser: boolean): 'remove' | 'keep' | null {
  if (!byUser) return null
  if (text === MERGE_REMOVE) return 'remove'
  if (text === MERGE_KEEP) return 'keep'
  return null
}
