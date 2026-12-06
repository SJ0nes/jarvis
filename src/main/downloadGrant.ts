// Download grants, the Jarvis side (guard review item 13): when a batch of refused commands is all the same program on
// links the lead's own goal names, the one inbox item also offers a standing yes for that program on those exact links
// until the goal ends. The offer is decided by the guard (`downloadOffer`) and worded here from its payload only, never
// from the Director's note. Pure functions; core.ts files the offer and makes the grant.

export interface DownloadOffer {
  prefix: string[]
  urls: string[]
}
type Known = { tool?: string; input?: unknown } | null
type OfferFn = (commands: string[], goal: string) => unknown

/** The offer the guard makes for these accepted keys, or null. Every key must be a Bash command Jarvis itself recorded. */
export function offerForBatch(keys: string[], known: (key: string) => Known, goal: string, downloadOffer: OfferFn | undefined): DownloadOffer | null {
  if (!downloadOffer || !keys.length || typeof goal !== 'string') return null
  const commands: string[] = []
  for (const k of keys) {
    const v = known(k)
    const cmd = (v?.input as { command?: unknown } | null | undefined)?.command
    if (v?.tool !== 'Bash' || typeof cmd !== 'string') return null
    commands.push(cmd)
  }
  try {
    return cleanOffer(downloadOffer(commands, goal))
  } catch {
    return null
  }
}

/** The guard's answer, checked once more for shape; anything odd is no offer. */
export function cleanOffer(raw: unknown): DownloadOffer | null {
  const o = raw as { prefix?: unknown; urls?: unknown } | null
  const words = (a: unknown): a is string[] => Array.isArray(a) && a.length > 0 && a.every((w) => typeof w === 'string' && w.length > 0)
  if (!o || !words(o.prefix) || !words(o.urls)) return null
  return { prefix: [...o.prefix], urls: [...o.urls] }
}

/** The line added to the inbox item: the program words and every link in full, and what a yes also does. */
export function offerWording(offer: DownloadOffer): string {
  return `A yes also lets this lead run the same program (${offer.prefix.join(' ')}) on these exact links again, with only --name number options added, until its current goal ends: ${offer.urls.join(' ')}`
}

/** What the grant records as its reason. */
export function offerReason(offer: DownloadOffer, count: number): string {
  return `the user said yes to ${count} refused commands: ${offer.prefix.join(' ')} on ${offer.urls.length} links named in the goal`.slice(0, 200)
}
