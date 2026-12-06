// Which voice is answering, as words for the screen. Pure, so it is tested without Electron.

/** Who a reply came from: a session (with the model it really runs) or an announcement from no session. */
export interface ReplyFrom {
  session: 'front voice' | 'Director' | 'announcement'
  /** The model the session was running; left out when it is not known. */
  model?: string
}

const known = (model: string | null | undefined): string | undefined => (model && model.trim() ? model.trim() : undefined)

/** The label for a reply from session `id` ('front', 'director'), or from no session (null: a brief or announcement). */
export function replyFrom(id: string | null, model?: string | null): ReplyFrom {
  if (id === 'front') return { session: 'front voice', model: known(model) }
  if (id === 'director') return { session: 'Director', model: known(model) }
  return { session: 'announcement' }
}

/** "front voice · sonnet", "Director · fable", "announcement". */
export function fromLabel(from: ReplyFrom | undefined): string {
  if (!from) return ''
  return from.model ? `${from.session} · ${from.model}` : from.session
}

/**
 * The live mode, from what is running now (not the saved setting). `front` and `director` are the running model, or
 * null when that session is not running ('' when it runs on a model that is not known). Returns null when neither runs (Jarvis is off).
 */
export function modeText(m: { auto: boolean; front: string | null; director: string | null }): string | null {
  const name = (label: string, model: string | null): string => (known(model) ? `${label} ${known(model)}` : label)
  // An empty string means running with an unknown model; null means not running.
  const front = m.front !== null
  const director = m.director !== null
  if (!front && !director) return null
  if (!m.auto) return director ? `Director only (${known(m.director) ?? 'model n/a'})` : null
  if (front && director) return `Auto: ${name('front voice', m.front)} + ${name('Director', m.director)}`
  if (front) return `Auto: ${name('front voice', m.front)}, Director not started yet`
  return `Auto: ${name('Director', m.director)} only, front voice not running`
}
