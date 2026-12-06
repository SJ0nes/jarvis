// "Next", "skip" or "later", said or typed alone, never decides an inbox item: the item stays.

const SKIP = /^\W*(?:(?:ok(?:ay)?|jarvis)\W+)?(?:next(?: one| please)?|skip(?: that| it| this(?: one)?| for now)?|later|go on|move on|not now)(?:\W+(?:please|jarvis))?\W*$/i

export function isSkip(text: string): boolean {
  return SKIP.test(text.trim())
}
