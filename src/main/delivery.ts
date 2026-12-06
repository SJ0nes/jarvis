// Where a decision made in the inbox goes. Only the lead that asked, still on the same task, is typed into; anything
// else goes to the Director as an event. Typing an approval into a finished lead starts a new turn, which files a
// new report, which gets approved: a loop. And a lead on a different task has no use for another task's decision.
import { isSkip } from '../shared/skipWords.ts'

export type DeliveryDecision = 'approve' | 'reject' | 'answer' | 'ok' | 'default'

export interface DeliveryItem {
  kind: 'question' | 'report' | 'default' | 'login'
  from: string
  /** The task the asking lead was on when it filed this; absent on old saved items. */
  taskId?: string
  question: string
}

/** The live state of the lead the item came from; leave out when that session is not running or is not a lead. */
export interface DeliveryLead {
  id: string
  taskId?: string
}

/** True when the text ends in a question (closing quotes, brackets and emphasis marks aside). */
export function asksSomething(text: string): boolean {
  return /\?[\s)\]"'*_`]*$/.test(text.trim())
}

export function deliveryFor(a: { item: DeliveryItem; decision: DeliveryDecision; comment?: string; lead?: DeliveryLead | null }): 'lead' | 'director' {
  const { item, decision, lead } = a
  if (!lead || !item.taskId || item.from !== lead.id || lead.taskId !== item.taskId) return 'director'
  const plainApprove = (decision === 'approve' || decision === 'ok') && !a.comment?.trim()
  if (plainApprove) return item.kind === 'report' && asksSomething(item.question) ? 'lead' : 'director'
  return 'lead'
}

/**
 * "next", "skip" or "later" never decides an item (unless it is one of the item's own options). The user's button press
 * on a report or a default is an explicit decision, so there only the words are dropped.
 */
export function decisionWords(kind: DeliveryItem['kind'], decision: string, comment: string, options: string[], byUser = false): { skip: boolean; comment: string } {
  const c = comment.trim()
  if (!isSkip(c) || options.some((o) => o.toLowerCase() === c.toLowerCase())) return { skip: false, comment: c }
  return byUser && kind !== 'question' && decision !== 'answer' ? { skip: false, comment: '' } : { skip: true, comment: c }
}

/** True only when the text is a bare yes (optionally ending in "." or "!" and then anything), so a conditional yes does not grant an approval. */
export function grantsApproval(text: string): boolean {
  return /^(yes|yeah|yep|y|ok|okay|sure|approved?(?: once)?|do it|push it|go ahead)\s*(?:[.!]|$)/i.test(text.trim())
}

/** An item whose yes lets a guarded action run (an approval key, a batch, or a standing browser grant). */
export interface GuardedItem {
  approvalKey?: string
  approvalKeys?: string[]
  grant?: unknown
  /** A git push the Director may not make alone. */
  push?: unknown
  /** A merge of a worktree lead's branch into main. */
  merge?: unknown
}

const guarded = (q: GuardedItem): boolean => !!q.approvalKey || !!q.approvalKeys?.length || !!q.grant || !!q.push || !!q.merge

/** Only the user approves a guarded action: any decision but a refusal from anyone else is turned away. */
export function onlyUserMayApprove(q: GuardedItem, byUser: boolean, decision: string): boolean {
  return guarded(q) && !byUser && decision !== 'reject'
}

/** A guarded item's answer lets its actions run only when the user gave it and it is a bare yes. */
export function approvesGuarded(q: GuardedItem, text: string, byUser: boolean): boolean {
  return guarded(q) && byUser && grantsApproval(text)
}
