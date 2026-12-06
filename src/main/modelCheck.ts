// Whether the chosen models answer on this Claude plan: one tiny headless message each, through the user's own
// `claude` CLI (subscription, no API key, no --bare), with no tools at all.
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { sessionEnv } from './host.ts'
import { MODELS } from './profile.ts'

/** One run's end: its exit code and output, or a null code and why it never gave one. */
export interface ModelRan {
  code: number | null
  out: string
  err: string
  why?: string
}
export type ModelRun = (model: string) => Promise<ModelRan>

const TIMEOUT_MS = 90_000

/** The arguments (after cmd.exe), as for the post judge (postWatcher.ts), with a JSON answer. */
export const modelCheckArgs = (model: string): string[] => ['/d', '/c', 'claude', '-p', '--model', model, '--restricted', '--tools', '', '--strict-mcp-config',
  '--disable-slash-commands', '--output-format', 'json', '-n', 'Jarvis model check']

/** One command with the check's message on stdin. On a timeout the whole process tree is gone before it answers. */
export const runCli = (file: string, args: string[], timeoutMs: number): Promise<ModelRan> =>
  new Promise((done) => {
    const child = spawn(file, args, { cwd: tmpdir(), env: sessionEnv(), windowsHide: true })
    let out = ''
    let err = ''
    const end = (code: number | null, why?: string): void => {
      clearTimeout(timer)
      done({ code, out, err, why })
    }
    const timer = setTimeout(() => {
      // child.kill() would only end cmd.exe and leave claude running under it.
      if (child.pid) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
      child.kill()
      end(null, `it did not answer within ${timeoutMs / 1000} seconds`)
    }, timeoutMs)
    child.stdout.on('data', (b) => (out += b.toString()))
    child.stderr.on('data', (b) => (err += b.toString()))
    child.on('error', (e) => end(null, `it could not be run (${e.message})`))
    child.on('close', (code) => end(code))
    child.stdin.on('error', () => {})
    child.stdin.end('Reply with the word ok.')
  })

const run: ModelRun = (model) => runCli('cmd.exe', modelCheckArgs(model), TIMEOUT_MS)

interface Answer {
  is_error?: boolean
  result?: unknown
  modelUsage?: Record<string, unknown>
}

const parse = (out: string): Answer | null => {
  try {
    const v: unknown = JSON.parse(out)
    return typeof v === 'object' && v !== null ? (v as Answer) : null
  } catch {
    return null
  }
}

const firstLine = (s: string): string => s.trim().split(/\r?\n/)[0].trim().slice(0, 200)

/** The CLI's clear ways of saying the model is not available to this user. Anything else is only "could not check". */
const REFUSALS = [
  /there['’]s an issue with the selected model/i,
  /\bmodel\b[^\n]{0,60}?(?:\bnot|n['’]t)\s+(?:currently\s+)?(?:available|included)\s+(?:on|in|with)\s+(?:your|this|the)\b[^.\n]{0,60}?\b(?:plan|subscription)\b/i,
  /\byou (?:do not|don['’]t) have access to (?:the |this |that )?(?:selected )?(?:[\w.-]+ )?model\b/i
]

const label = (model: string): string => MODELS.find((m) => m.id === model)?.label ?? model

/** Worded to follow "Please give" in the setup screen. */
const refusal = (model: string, what: string): string => `a model other than ${label(model)} (it may not be on this Claude plan, so pick another): ${what}`

type Finding = { refused: string } | { unchecked: string } | null

const unchecked = (model: string, why: string): Finding => ({ unchecked: `${label(model)} could not be checked: ${why}` })

async function checkOne(model: string, exec: ModelRun): Promise<Finding> {
  let r: ModelRan
  try {
    r = await exec(model)
  } catch (e) {
    return unchecked(model, firstLine((e as Error).message))
  }
  const a = parse(r.out)
  if (r.code !== 0 || !a || a.is_error) {
    const said = a?.is_error && typeof a.result === 'string' ? a.result : [r.err.trim(), a ? '' : r.out.trim()].filter(Boolean).join('\n')
    // The line that refuses, not whatever warning came before it.
    const refuses = (s: string): boolean => REFUSALS.some((x) => x.test(s))
    if (refuses(said)) return { refused: refusal(model, firstLine(said.split(/\r?\n/).find(refuses) ?? said)) }
    return unchecked(model, [r.why, firstLine(said)].filter(Boolean).join(': ') || `claude gave no readable answer (exit code ${r.code})`)
  }
  const used = Object.keys(a.modelUsage ?? {})
  if (used.length && !used.some((k) => k.includes(model))) return unchecked(model, `Claude used another model (${used.join(', ').slice(0, 200)})`)
  return null
}

/** `refused` blocks the choice; `unchecked` is only a warning. */
export interface ModelCheck {
  refused: string[]
  unchecked: string[]
}

/** Both empty when each chosen model answers. Auto stands for the two models it runs on. */
export async function checkModels(models: string[], exec: ModelRun = run): Promise<ModelCheck> {
  const distinct = [...new Set(models.flatMap((m) => (m === 'auto' ? ['fable', 'sonnet'] : [m])))]
  const found = await Promise.all(distinct.map((m) => checkOne(m, exec)))
  return {
    refused: found.flatMap((f) => (f && 'refused' in f ? [f.refused] : [])),
    unchecked: found.flatMap((f) => (f && 'unchecked' in f ? [f.unchecked] : []))
  }
}
