// Director events held in a file while no Director is running, so a quit does not lose them. One JSON object per line.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

export function append(file: string, line: string): void {
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), line }) + '\n')
}

/** Every line in the file, in order (corrupt ones skipped); the file is emptied. A missing file gives []. */
export function takeAll(file: string): string[] {
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try {
      const line = (JSON.parse(l) as { line?: unknown }).line
      return typeof line === 'string' ? [line] : []
    } catch {
      return []
    }
  })
  writeFileSync(file, '')
  return lines
}

export function putBack(file: string, lines: string[]): void {
  for (const l of lines) append(file, l)
}
