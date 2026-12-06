/** How long the user's next desk turn is taken as the answer to a spoken question. */
export const PENDING_QUESTION_MS = 3 * 60_000

export type Route = 'front' | 'director'
export interface PendingQuestion {
  id: Route
  at: number
}

export interface RouteInput {
  forced?: 'director'
  auto: boolean
  frontRunning: boolean
  directorRunning: boolean
  pending: PendingQuestion | null
  now: number
  windowMs?: number
}

/** Which session gets a desk turn: a forced hand-up, then the session whose question is waiting, then the default route. */
export function routeDesk(i: RouteInput): Route {
  if (i.forced === 'director') return 'director'
  const p = i.pending
  if (p && i.now - p.at < (i.windowMs ?? PENDING_QUESTION_MS) && (p.id === 'front' ? i.frontRunning : i.directorRunning)) return p.id
  return i.auto && i.frontRunning ? 'front' : 'director'
}
