// Standing permissions for browser leads: a scoped grant the user gives once, signed so the guard (which runs in its
// own process) can tell Jarvis wrote it. Pure and small; core.ts decides when a grant is made or cleared.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'

export type Kind = 'drag' | 'type' | 'key' | 'network'
/** In this order wherever kinds are listed. */
export const KINDS: readonly Kind[] = ['drag', 'type', 'key', 'network']
export interface Site {
  host: string
  kinds: Kind[]
}
export interface Grant {
  id: string
  lead: string
  taskId: string
  sites: Site[]
  reason: string
  createdAt: number
  expiresAt: number
}
/** A standing yes for one program (`prefix`, the words before the link) to fetch exactly these links, for one lead. */
export interface DownloadGrant {
  id: string
  lead: string
  taskId: string
  prefix: string[]
  urls: string[]
  reason: string
  createdAt: number
  expiresAt: number
}

/** Hard cap on a grant's life; it also ends with the task. */
export const GRANT_TTL_MS = 8 * 60 * 60_000
export const MAX_SITES = 5

/** One ed25519 pair per run; the private key stays in memory, the public key goes to sessions as base64 SPKI DER. */
export function newGrantKeys(): { privateKey: KeyObject; publicKeyB64: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicKeyB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }
}

/** `host` or `host:port`, lower-case. A pasted scheme and path are dropped. Null for anything else (wildcards, spaces, user@). */
export function normaliseHost(input: string): string | null {
  const t = input.trim()
  if (!t || /\s/.test(t) || t.includes('*') || t.includes('@')) return null
  const noScheme = t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const host = (noScheme.split(/[/?#]/)[0] ?? '').toLowerCase()
  const m = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:(\d{1,5}))?$/.exec(host)
  if (!m) return null
  if (m[5] !== undefined && (Number(m[5]) < 1 || Number(m[5]) > 65535)) return null
  return host
}

/** Checks and tidies a requested scope: hosts normalised, repeats merged, kinds in canonical order. */
export function normaliseSites(raw: { host: string; kinds: string[] }[]): { sites: Site[] } | { error: string } {
  if (!raw.length) return { error: 'Give at least one site.' }
  const byHost = new Map<string, Set<Kind>>()
  for (const s of raw) {
    const host = normaliseHost(s.host)
    if (!host) return { error: `"${s.host}" is not an exact host (no wildcards, spaces or user@); give it as the page lands, such as www.example.com or localhost:5173.` }
    if (!s.kinds.length) return { error: `Give at least one kind for ${host}.` }
    const set = byHost.get(host) ?? new Set<Kind>()
    for (const k of s.kinds) {
      if (!(KINDS as readonly string[]).includes(k)) return { error: `"${k}" is not a kind; use ${KINDS.join(', ')}.` }
      set.add(k as Kind)
    }
    byHost.set(host, set)
  }
  if (byHost.size > MAX_SITES) return { error: `At most ${MAX_SITES} sites in one grant.` }
  return { sites: [...byHost].map(([host, set]) => ({ host, kinds: KINDS.filter((k) => set.has(k)) })) }
}

const KIND_WORDS: Record<Kind, string> = { drag: 'drag', type: 'type', key: 'press keys', network: 'read network requests' }

/** The inbox question, built from the payload so the Director cannot word the scope. */
export function describeGrant(lead: string, sites: Site[], project?: string): string {
  const on = sites.map((s) => `on ${s.host}: ${KINDS.filter((k) => s.kinds.includes(k)).map((k) => KIND_WORDS[k]).join(', ')}`).join('; ')
  return `Let ${lead}${project ? ` (${project})` : ''}, for its current task only, ${on}. The guard refuses typing it can tell is a password, card number or login, and account, settings and payment pages; other sites and anything on the always-ask list still ask. Ends when the task ends or you withdraw it.`
}

export function createGrantStore(now: () => number = Date.now) {
  let grants: Grant[] = []
  // Kept apart from `grants`, so a reader of browser grants never meets an entry without sites.
  let downloads: DownloadGrant[] = []
  /** The video links the user wrote that each session may /watch without asking (see userLinks.ts). */
  let links: { lead: string; urls: string[] }[] = []
  const live = (): Grant[] => (grants = grants.filter((g) => g.expiresAt > now()))
  const liveDownloads = (): DownloadGrant[] => (downloads = downloads.filter((d) => d.expiresAt > now()))
  return {
    add(g: { lead: string; taskId: string; sites: Site[]; reason: string }): Grant {
      const createdAt = now()
      const grant: Grant = { id: randomBytes(6).toString('hex'), ...g, createdAt, expiresAt: createdAt + GRANT_TTL_MS }
      grants.push(grant)
      return grant
    },
    addDownload(d: { lead: string; taskId: string; prefix: string[]; urls: string[]; reason: string }): DownloadGrant {
      const createdAt = now()
      const grant: DownloadGrant = { id: randomBytes(6).toString('hex'), ...d, prefix: [...d.prefix], urls: [...d.urls], createdAt, expiresAt: createdAt + GRANT_TTL_MS }
      downloads.push(grant)
      return grant
    },
    list: (): Grant[] => [...live()],
    downloads: (): DownloadGrant[] => [...liveDownloads()],
    withdraw(id: string): boolean {
      const n = grants.length + downloads.length
      grants = grants.filter((g) => g.id !== id)
      downloads = downloads.filter((d) => d.id !== id)
      return grants.length + downloads.length < n
    },
    /** Replaces one session's links; true when that changed anything. */
    setLinks(lead: string, urls: string[]): boolean {
      const next = [...new Set(urls)]
      const old = links.find((l) => l.lead === lead)?.urls ?? []
      if (old.length === next.length && next.every((u) => old.includes(u))) return false
      links = links.filter((l) => l.lead !== lead)
      if (next.length) links.push({ lead, urls: next })
      return true
    },
    /** Removes the lead's links too. Returns how many grants it removed, browser and download grants together. */
    clearLead(lead: string): number {
      links = links.filter((l) => l.lead !== lead)
      const n = grants.length + downloads.length
      grants = grants.filter((g) => g.lead !== lead)
      downloads = downloads.filter((d) => d.lead !== lead)
      return n - grants.length - downloads.length
    },
    /** The file the guard reads: `{ body, sig }`, live grants only, both kinds and the links signed together. */
    serialise(privateKey: KeyObject): string {
      const body = JSON.stringify({ grants: live(), downloads: liveDownloads(), ...(links.length ? { links } : {}) })
      return JSON.stringify({ body, sig: sign(null, Buffer.from(body), privateKey).toString('base64') })
    }
  }
}
