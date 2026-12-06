// Did the user ask to lift a plan hold from their phone over Claude Code Remote Control? Read from the session's
// transcript. Only a prompt the user typed in a remote client counts: tool results, peer messages, task
// notifications and Jarvis typing into the terminal never do. Anything unsure is false.
import fs from 'node:fs'

const WORDS = /^resume(?: everything)?[.!]?$/i

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The prompt's text, only when the content is a string or nothing but text blocks. */
function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length === 0) return null
  if (!content.every((b) => isObject(b) && b.type === 'text' && typeof b.text === 'string')) return null
  return content.map((b) => (b as { text: string }).text).join('\n')
}

function asks(line: string, since: number): boolean {
  let o: unknown
  try {
    o = JSON.parse(line)
  } catch {
    return false
  }
  if (!isObject(o) || o.type !== 'user' || o.isMeta === true || o.isSidechain === true || o.promptSource === 'system') return false
  if (!isObject(o.origin) || o.origin.kind !== 'human') return false
  if (typeof o.clientPlatform !== 'string' || !o.clientPlatform) return false
  if (typeof o.timestamp !== 'string' || !(Date.parse(o.timestamp) > since)) return false
  if (!isObject(o.message)) return false
  const text = textOf(o.message.content)
  return text !== null && WORDS.test(text.trim())
}

/** True only when the transcript holds a remote-client "resume" from the user, later than `since` (ms). Never throws. */
export function phoneResumeAsked(transcript: string | null, since: number): boolean {
  if (!transcript) return false
  try {
    return fs.readFileSync(transcript, 'utf8').split('\n').some((l) => l.includes('"clientPlatform"') && asks(l, since))
  } catch {
    return false
  }
}
