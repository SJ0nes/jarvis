// Opening and closing the apps listed in the profile, by voice (see voiceCommands.ts). Everything run or opened comes
// from the profile, never from the words heard. No shell and no command line: Electron's shell opens, and tasklist and
// taskkill are run directly. Closing only asks (never /F or /T), so an app with unsaved work can ask first.
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { normalise, type Outcome, type VoiceCommand } from './voiceCommands.ts'

export interface AppEntry {
  name: string
  aliases?: string[]
  /** A .exe or .lnk file, a folder, or an http or https address. */
  open: string
  /** The image name that shows it is running, and that close asks to end. */
  process?: string
  /** Spoken rundowns of the app's own data file; checked by appRundown.ts, which skips a bad one. */
  rundown?: unknown
  /** Spoken changes to the app's own data; checked by appChanges.ts, which skips a bad block. */
  changes?: unknown
}

export type Exec = (file: string, args: string[]) => Promise<{ failed: boolean; stdout: string }>

/** Electron's shell: `path` resolves to an error message, empty when it opened. */
export interface Opener {
  path: (path: string) => Promise<string>
  url: (url: string) => Promise<void>
  /** What a .lnk points at; throws when it cannot be read. Left out, no shortcut is opened. */
  shortcut?: (path: string) => { target: string; args?: string }
}

export interface AppDeps {
  exec: Exec
  /** null = there is nothing to open with. */
  opener: Opener | null
  sleep: (ms: number) => Promise<void>
  now: () => number
}

export const runFile: Exec = (file, args) =>
  new Promise((resolve) => void execFile(file, args, { windowsHide: true, timeout: 5000 }, (error, stdout) => resolve({ failed: !!error, stdout: String(stdout) })))

// A word character first, so a name is never read as a switch.
const PROCESS = /^\w[\w .()+-]{0,63}\.exe$/i
/** Closing these would take down Windows, a terminal or Jarvis and its sessions. */
const NEVER_CLOSE = new Set(
  ['explorer', 'claude', 'node', 'electron', 'jarvis', 'cmd', 'powershell', 'pwsh', 'bash', 'conhost', 'windowsterminal', 'openconsole', 'svchost', 'winlogon', 'csrss', 'lsass', 'services', 'wininit', 'dwm', 'taskmgr', 'sihost', 'smss', 'fontdrvhost', 'ctfmon', 'spoolsv', 'shellexperiencehost', 'startmenuexperiencehost', 'searchhost', 'msedgewebview2'].map((n) => `${n}.exe`)
)

/** The path in Windows form when it is on a drive of this PC's: no network or device path, no hidden file stream. */
export const localPath = (raw: string): string | null => (!/\p{Cc}/u.test(raw) && /^[a-z]:[\\/][^:"<>|?*]*$/i.test(raw) ? raw.replace(/\//g, '\\') : null)

/** An existing .exe file, or an existing folder not named like one. */
function exeOrFolder(path: string): boolean {
  try {
    const found = statSync(path)
    return /\.exe$/i.test(path) ? found.isFile() : found.isDirectory()
  } catch {
    return false
  }
}

/** Whether a shortcut points at something the list could name itself, and passes it nothing. */
function plainShortcut(path: string, read: Opener['shortcut']): boolean {
  if (!read) return false
  try {
    const link = read(path)
    const to = localPath(link.target)
    return !link.args?.trim() && !!to && !/\.lnk$/i.test(to) && exeOrFolder(to)
  } catch {
    return false
  }
}

/** What `open` stands for, or null when it is not something that may be opened. */
function target(open: string): { url: string } | { path: string } | null {
  if (/\p{Cc}/u.test(open)) return null
  if (/^https?:\/\//i.test(open)) {
    if (/\s/.test(open)) return null
    try {
      const url = new URL(open)
      return url.hostname ? { url: url.href } : null
    } catch {
      return null
    }
  }
  // A shortcut is looked inside when it is opened.
  const path = localPath(open)
  return path && (/\.lnk$/i.test(path) || exeOrFolder(path)) ? { path } : null
}

/** What is wrong with one entry of the profile's list; null when it is usable. */
function problem(entry: unknown): string | null {
  const e = (entry ?? {}) as Partial<Record<keyof AppEntry, unknown>>
  if (typeof e.name !== 'string' || !normalise(e.name)) return 'it needs a name'
  if (e.aliases !== undefined && !(Array.isArray(e.aliases) && e.aliases.every((a) => typeof a === 'string'))) return 'aliases must be a list of names'
  if (typeof e.open !== 'string' || !target(e.open)) return 'open must be an existing .exe file, a .lnk file, an existing folder, or an http or https address'
  if (e.process !== undefined && !(typeof e.process === 'string' && e.process === e.process.trim() && PROCESS.test(e.process))) return 'process must be an image name such as app.exe'
  return null
}

/** The usable entries of the profile's `apps`. The others are skipped, with one warning saying why. */
export function readApps(raw: unknown, warn: (why: string) => void): AppEntry[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    warn('apps is not a list')
    return []
  }
  const bad: string[] = []
  const good = raw.filter((entry, i) => {
    const why = problem(entry)
    if (why) bad.push(`entry ${i + 1}: ${why}`)
    return !why
  }) as AppEntry[]
  if (bad.length) warn(bad.join('; '))
  return good
}

/** Whether the process is running; null when the process list cannot be read. */
async function isUp(deps: AppDeps, image: string): Promise<boolean | null> {
  const { failed, stdout } = await deps.exec('tasklist', ['/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${image}`])
  if (failed || !stdout.trim()) return null
  return stdout.split(/\r?\n/).some((line) => /^"([^"]*)"/.exec(line)?.[1].toLowerCase() === image.toLowerCase())
}

const LOOK_EVERY = 500

/** Looks until the process is up (or gone), the list cannot be read, or the time is spent; returns the last look. */
async function lookFor(deps: AppDeps, image: string, up: boolean, forMs: number): Promise<boolean | null> {
  const until = deps.now() + forMs
  for (;;) {
    const seen = await isUp(deps, image)
    if (seen === null || seen === up || deps.now() >= until) return seen
    await deps.sleep(LOOK_EVERY)
  }
}

const NO_LIST = 'not available: the process list could not be read.'

async function openApp(app: AppEntry, deps: AppDeps): Promise<Outcome> {
  const failed = (result: string): Outcome => ({ say: `I couldn't open ${app.name}.`, result })
  const to = target(app.open)
  if (!to) return failed('refused')
  if (!deps.opener) return failed('no-opener')
  if ('path' in to && /\.lnk$/i.test(to.path) && !plainShortcut(to.path, deps.opener.shortcut)) return failed('refused')
  try {
    if ('url' in to) await deps.opener.url(to.url)
    else if (await deps.opener.path(to.path)) return failed('open-failed')
  } catch {
    return failed('open-failed')
  }
  if (!app.process) return { say: `Opening ${app.name}.`, result: 'ok' }
  const up = await lookFor(deps, app.process, true, 8000)
  if (up === null) return { say: `I started ${app.name}. Whether it is running is ${NO_LIST}`, result: 'not-available' }
  return up ? { say: `${app.name} is open.`, result: 'ok' } : { say: `I started ${app.name} but I don't see it running yet.`, result: 'not-seen' }
}

async function closeApp(app: AppEntry, deps: AppDeps): Promise<Outcome> {
  const image = app.process
  if (!image) return { say: `I can't close ${app.name}: no process name in your app list.`, result: 'no-process' }
  if (NEVER_CLOSE.has(image.toLowerCase())) return { say: `I won't close ${app.name}: Jarvis never closes that process.`, result: 'refused' }
  const before = await isUp(deps, image)
  if (before === null) return { say: `I didn't close ${app.name}: whether it is running is ${NO_LIST}`, result: 'not-available' }
  if (!before) return { say: `${app.name} was not running.`, result: 'not-running' }
  // taskkill's exit code is not the answer (it fails when only one of several windows refuses): looking again is.
  await deps.exec('taskkill', ['/IM', image])
  const up = await lookFor(deps, image, false, 5000)
  if (up === null) return { say: `I asked ${app.name} to close. Whether it did is ${NO_LIST}`, result: 'not-available' }
  return up ? { say: `I asked ${app.name} to close but it is still running; it may be waiting on you.`, result: 'still-running' } : { say: `${app.name} is closed.`, result: 'ok' }
}

/** An open and a close command for each app. A name two apps share selects two commands, so it matches neither. */
export function appCommands(apps: readonly AppEntry[], deps: AppDeps): VoiceCommand[] {
  return apps.flatMap((app): VoiceCommand[] => {
    const names = [app.name, ...(app.aliases ?? [])].filter((n) => normalise(n))
    const phrases = (verbs: string[]): string[] => verbs.flatMap((v) => names.map((n) => `${v} ${n}`))
    return [
      { id: 'open-app', effect: 'change', app: app.name, phrases: phrases(['open', 'start', 'launch']), run: () => openApp(app, deps) },
      { id: 'close-app', effect: 'change', app: app.name, phrases: phrases(['close', 'quit', 'exit']), run: () => closeApp(app, deps) }
    ]
  })
}
