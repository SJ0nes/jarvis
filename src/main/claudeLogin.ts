// The Claude login: what Jarvis reads about it, in plain code with no model (every session dies with the login).

/**
 * What Jarvis keeps from `claude auth status`: nothing else from it is stored or logged.
 * `expiresAt` is epoch milliseconds, null when the CLI gives none. `na` is a fixed reason, never the CLI's output.
 */
export type LoginStatus = { loggedIn: boolean; expiresAt: number | null } | { na: string }

/**
 * When the latest login failure newer than `since` was written (epoch ms), from transcript lines (oldest first); null when
 * there is none or a normal reply follows it. Judged by the record's own fields, never its text, which anyone can quote.
 */
export function loginFailed(lines: string[], since = 0): number | null {
  let failedAt: number | null = null
  for (const line of lines) {
    let r: { type?: unknown; isApiErrorMessage?: unknown; error?: unknown; timestamp?: unknown; message?: { model?: unknown } } | null
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    if (r?.type !== 'assistant') continue
    const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
    if (!Number.isFinite(at)) continue
    if (r.isApiErrorMessage !== true) {
      if (r.message?.model !== '<synthetic>') failedAt = null
    } else if (r.error === 'authentication_failed' && at > since) failedAt = Math.max(at, failedAt ?? at)
  }
  return failedAt
}

function expiry(v: unknown): number | null {
  const at = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' && /^\d{4}-\d\d-\d\d/.test(v) ? Date.parse(v) : NaN
  return Number.isFinite(at) ? at : null
}

/** The output of `claude auth status`. It holds account fields, so nothing of it goes into the reason. */
export function parseAuthStatus(text: string): LoginStatus {
  try {
    const s = JSON.parse(text) as { loggedIn?: unknown; loginExpiresAt?: unknown } | null
    if (typeof s?.loggedIn === 'boolean') return { loggedIn: s.loggedIn, expiresAt: expiry(s.loginExpiresAt) }
  } catch {
    // The parse error quotes the input: drop it.
  }
  return { na: 'the login status could not be read from `claude auth status`' }
}
