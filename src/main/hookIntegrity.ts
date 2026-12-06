// An installed copy's hook scripts (hooks/guard.mjs and the others) are fixed at start: a session that edits one
// would turn the guard off for every session after it. Each session start compares them with what core saw at start.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, watch } from 'node:fs'
import { join } from 'node:path'

/** sha256 of every regular file directly in the hooks folder, by file name. */
export function hashHooks(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile()) continue
    out.set(e.name, createHash('sha256').update(readFileSync(join(dir, e.name))).digest('hex'))
  }
  return out
}

/** null when the folder still matches the baseline; otherwise the message that refuses a session start. */
export function checkHooks(dir: string, baseline: Map<string, string>): string | null {
  let now: Map<string, string>
  try {
    now = hashHooks(dir)
  } catch (e) {
    return changed(`the hooks folder could not be read (${e instanceof Error ? e.message : String(e)})`)
  }
  for (const [name, hash] of baseline) {
    if (!now.has(name)) return changed(`hooks/${name} is missing`)
    if (now.get(name) !== hash) return changed(`hooks/${name} changed`)
  }
  for (const name of now.keys()) if (!baseline.has(name)) return changed(`hooks/${name} is new`)
  return null
}

type Watcher = { on: (event: 'error', cb: (e: Error) => void) => unknown; close: () => void }
export type WatchHooksOptions = {
  /** null while the hooks are as they should be; otherwise the reason. */
  check: () => string | null
  /** The check failed, or watching was lost (the reason says which). Called again on every later failing check. */
  onFail: (reason: string) => void
  /** The check passed again after watching had been lost. */
  onOk?: () => void
  intervalMs?: number
  /** Test seam: replaces fs.watch. */
  watch?: (dir: string, onChange: () => void) => Watcher
}

/** Runs the check on every change in the hooks folder and on a timer (the timer also covers a watcher that went quiet or died). Fails closed: a watcher error calls onFail and the timer carries on. */
export function watchHooks(dir: string, opts: WatchHooksOptions): { close: () => void } {
  let lost = false
  let watcher: Watcher | null = null
  const lose = (why: string): void => {
    lost = true
    opts.onFail(`Jarvis lost track of its hooks folder (watching failed: ${why}). Reinstall Jarvis.`)
  }
  const closeWatcher = (): void => {
    try {
      watcher?.close()
    } catch {
      // already closed
    }
    watcher = null
  }
  /** Creates the watcher; true when it is running. A failure is reported by the caller. */
  const arm = (): string | null => {
    try {
      const make: NonNullable<WatchHooksOptions['watch']> = opts.watch ?? ((d, cb) => watch(d, cb))
      const w = make(dir, run)
      w.on('error', (e: Error) => {
        if (watcher !== w) return
        closeWatcher()
        lose(e.message)
      })
      watcher = w
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }
  function run(): void {
    // After a watcher error, stay failed until the watcher is back; the timer tries again on every tick.
    if (lost && !watcher) arm()
    const bad = opts.check()
    if (bad) opts.onFail(bad)
    else if (lost && watcher) {
      lost = false
      opts.onOk?.()
    }
  }
  const timer = setInterval(run, opts.intervalMs ?? 60_000)
  timer.unref()
  const first = arm()
  if (first !== null) lose(first)
  return {
    close: () => {
      clearInterval(timer)
      closeWatcher()
    }
  }
}

const changed = (what: string): string =>
  `${what}: Jarvis's hooks differ from the installed version, so the session was not started. Reinstall Jarvis.`

/** Set by the build (electron.vite.config.ts): sha256 of every file in hooks/, by name. Undefined outside a build. */
/* oxlint-disable no-underscore-dangle */
declare const __JARVIS_HOOK_HASHES__: Record<string, string> | undefined

/** The hashes fixed at build time, or undefined when this run was not built with them. */
export const builtHookHashes = (): Record<string, string> | undefined => (typeof __JARVIS_HOOK_HASHES__ === 'undefined' ? undefined : __JARVIS_HOOK_HASHES__)
/* oxlint-enable no-underscore-dangle */

/** The refusal for an installed copy that has no usable build-time hashes (fail closed). */
export const NO_HOOK_HASHES = `This build of Jarvis has no record of what its hooks should be, so the session was not started. Reinstall Jarvis.`
