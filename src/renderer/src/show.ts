// Things Jarvis shows: a reply's "Show: <address>" lines are displayed in the conversation, not read aloud.

/** A reply's http(s) addresses to show, and the rest of its text (what is said). */
export function splitShow(text: string): { said: string; shows: string[] } {
  const shows: string[] = []
  const said = text
    .split('\n')
    .filter((l) => {
      const m = /^\s*Show:\s*(\S+)\s*$/i.exec(l)
      if (m && /^https?:\/\//i.test(m[1])) shows.push(m[1])
      return !m
    })
    .join('\n')
    .trim()
  return { said, shows }
}

/** A preview running on this computer, shown live in the conversation. */
export const isLocal = (u: string): boolean => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(u)
