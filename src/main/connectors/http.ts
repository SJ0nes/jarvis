// The one way connectors call an outside API. Ported from an earlier sync helper on 2026-11-24: a 10 s
// timeout, back-off on 429 (its Retry-After, else 1 s, 2 s, 4 s) and on 5xx, then give up, and every response
// checked against the shape the caller expects. Errors carry a short code and the status only: never the URL
// (it may hold a token), never the response body, never a key. Only GET goes through here: connectors read.

const TIMEOUT_MS = 10_000
const BACKOFF_MS = [1_000, 2_000, 4_000]
/** A longer wait than this would hold up the brief; give up instead. */
const MAX_WAIT_MS = 60_000

export type FetchErrorCode = 'timeout' | 'network' | 'rate_limited' | 'http_error' | 'bad_response' | 'key_rejected' | 'not_found'

export class FetchError extends Error {
  readonly code: FetchErrorCode
  readonly status: number | null
  constructor(code: FetchErrorCode, status: number | null = null) {
    super(status === null ? `outside call failed: ${code}` : `outside call failed: ${code} (${status})`)
    this.name = 'FetchError'
    this.code = code
    this.status = status
  }
}

type Attempt = { ok: true; body: unknown } | { ok: false; status: number; retryAfter: string | null }

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

async function attempt(fetcher: Fetcher, url: string, headers: Record<string, string>, timeoutMs: number): Promise<Attempt> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetcher(url, { method: 'GET', headers, signal: controller.signal })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, status: response.status, retryAfter: response.headers.get('retry-after') }
    }
    try {
      return { ok: true, body: await response.json() }
    } catch {
      if (controller.signal.aborted) throw new FetchError('timeout')
      throw new FetchError('bad_response', response.status)
    }
  } catch (error) {
    if (error instanceof FetchError) throw error
    throw new FetchError(controller.signal.aborted ? 'timeout' : 'network')
  } finally {
    clearTimeout(timer)
  }
}

function retryAfterMs(header: string | null): number | null {
  if (header === null) return null
  const text = header.trim()
  if (/^\d+$/.test(text)) return Number(text) * 1_000
  const at = Date.parse(text)
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now())
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export interface GetOptions {
  /** Epoch ms: no call starts after it and no back-off waits past it. */
  deadline?: number
  fetcher?: Fetcher
}

/** GETs JSON and returns it once `check` accepts it. 401/403 is `key_rejected`, 404 `not_found`. */
export async function getJson<T>(url: string, headers: Record<string, string>, check: (v: unknown) => v is T, o: GetOptions = {}): Promise<T> {
  const fetcher = o.fetcher ?? fetch
  const left = (): number => (o.deadline === undefined ? Infinity : o.deadline - Date.now())
  for (let tries = 0; ; tries++) {
    if (left() <= 0) throw new FetchError('timeout')
    const result = await attempt(fetcher, url, headers, Math.min(TIMEOUT_MS, left()))
    if (result.ok) {
      if (!check(result.body)) throw new FetchError('bad_response')
      return result.body
    }
    const { status } = result
    if (status === 401 || status === 403) throw new FetchError('key_rejected', status)
    if (status === 404) throw new FetchError('not_found', status)
    if (status !== 429 && status < 500) throw new FetchError('http_error', status)
    const code: FetchErrorCode = status === 429 ? 'rate_limited' : 'http_error'
    if (tries >= BACKOFF_MS.length) throw new FetchError(code, status)
    const wait = (status === 429 ? retryAfterMs(result.retryAfter) : null) ?? BACKOFF_MS[tries]
    if (wait > MAX_WAIT_MS || wait >= left()) throw new FetchError(code, status)
    await sleep(wait)
  }
}

/** A short reason for the user, never holding a key or URL. */
export function reason(e: unknown): string {
  if (e instanceof FetchError) {
    const words: Record<FetchErrorCode, string> = {
      timeout: 'it timed out', network: 'no network', rate_limited: 'rate limited, try again in a minute', http_error: `it answered ${e.status ?? 'an error'}`,
      bad_response: 'its answer was not in the expected shape', key_rejected: 'the key was refused (wrong, expired or missing a permission)', not_found: 'that endpoint was not found'
    }
    return words[e.code]
  }
  return 'an unexpected error'
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
export const isList = (v: unknown): v is unknown[] => Array.isArray(v)

/** GETs a page or feed as text (RSS, HTML), with the same timeout; one try, since these are for a brief. */
export async function getText(url: string, headers: Record<string, string>, o: GetOptions = {}): Promise<string> {
  const fetcher = o.fetcher ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.min(TIMEOUT_MS, o.deadline === undefined ? Infinity : Math.max(1, o.deadline - Date.now())))
  try {
    const response = await fetcher(url, { method: 'GET', headers, signal: controller.signal })
    if (response.status === 401 || response.status === 403) throw new FetchError('key_rejected', response.status)
    if (response.status === 404) throw new FetchError('not_found', 404)
    if (response.status === 429) throw new FetchError('rate_limited', 429)
    if (!response.ok) throw new FetchError('http_error', response.status)
    return await response.text()
  } catch (error) {
    if (error instanceof FetchError) throw error
    throw new FetchError(controller.signal.aborted ? 'timeout' : 'network')
  } finally {
    clearTimeout(timer)
  }
}
