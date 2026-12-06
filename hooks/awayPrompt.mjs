// PermissionRequest hook: while an unattended run is open nobody can answer a prompt, so it becomes a refusal.
import { readFileSync } from 'node:fs'

function runOpen() {
  try {
    const file = process.env.JARVIS_RUN_LOG
    if (!file) return false
    const log = JSON.parse(readFileSync(file, 'utf8'))
    return log?.version === 1 && log.endedAt === null
  } catch {
    return false
  }
}

const MESSAGE =
  'The user is away during an unattended run, so nobody can answer a prompt. This action is refused. Do not wait or retry it another way; go on with other agreed work.'

process.stdin.on('error', () => {})
process.stdin.resume()
process.stdin.on('end', () => {
  try {
    if (runOpen()) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: MESSAGE } } }))
  } catch {
    // never throw: no output keeps today's prompt
  }
  process.exit(0)
})
