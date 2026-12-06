// Video links the user wrote themselves: the only ones the guard lets the /watch script fetch without asking. Fed only
// from the user's own text entry points, never from anything a session wrote. Kept in memory only.

/** A copy of the guard's list in hooks/guard.mjs (the hook is standalone and cannot import .ts). */
const HOSTS = new Set(['youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'x.com', 'twitter.com', 'instagram.com'].flatMap((h) => [h, `www.${h}`, `m.${h}`]))

/** The https links to listed video sites in a text, whole words only, trailing punctuation taken off. */
export function videoLinks(text: string): string[] {
  const found = text.match(/(?<![A-Za-z0-9=/?&%+._~#@-])https:\/\/[^\s<>"'`‘’“”]+/g) ?? []
  const links = found
    .map((l) => l.replace(/[.,;:!?)\]}|*…]+$/, ''))
    .filter((l) => /^[A-Za-z0-9._~\-/?&=%+:,@#]+$/.test(l) && HOSTS.has(/^https:\/\/([^/?#]+)/.exec(l)?.[1] ?? ''))
  return [...new Set(links)]
}

export function createUserLinks() {
  const written = new Set<string>()
  /** Links the user sent straight to a lead, for the task it had then. */
  const direct = new Map<string, { taskId: string; urls: Set<string> }>()
  const wrote = (text: string): string[] => {
    const links = videoLinks(text)
    for (const l of links) written.add(l)
    return links
  }
  return {
    /** The user wrote this to Jarvis. */
    wrote: (text: string): void => void wrote(text),
    /** The user wrote this straight to a lead; `taskId` is its current task, if it has one. */
    wroteToLead(lead: string, taskId: string | undefined, text: string): void {
      const links = wrote(text)
      if (!taskId || !links.length) return
      let d = direct.get(lead)
      if (d?.taskId !== taskId) direct.set(lead, (d = { taskId, urls: new Set() }))
      for (const l of links) d.urls.add(l)
    },
    /** A goal is the Director's words: its links count only where the user wrote the same one. */
    forTask(lead: string, task: { taskId: string; goal: string } | undefined): string[] {
      if (!task) return []
      const d = direct.get(lead)
      return [...new Set([...videoLinks(task.goal).filter((l) => written.has(l)), ...(d?.taskId === task.taskId ? d.urls : [])])]
    },
    all: (): string[] => [...written],
    drop: (lead: string): void => void direct.delete(lead)
  }
}
