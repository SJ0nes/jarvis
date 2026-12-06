// The user's profile: everything personal lives here, in the app-data folder, never in the repository.
// First run has no profile and shows the setup screen; prompts and the project map are made from the profile.
import { copyFileSync, cpSync, existsSync,mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AppEntry } from './appControl.ts'

export interface Rule {
  /** Shown to the session and the user: "the shop app's live database". */
  reason: string
  /** A JavaScript regular expression source, matched case-insensitively. */
  pattern: string
  /** Shell commands, or paths that file tools read or write. */
  kind: 'command' | 'path'
}

/** An Obsidian vault (or any notes folder) Jarvis may use: read only, or read and write. */
export interface Vault {
  path: string
  access: 'read' | 'write'
}

export interface Profile {
  /** What Jarvis calls the user. */
  name: string
  /** Where new projects go. */
  projectsRoot: string
  /** The folder holding one note per project (in an Obsidian vault, or a plain folder). */
  mapDir: string
  /** Whether the map is kept in Obsidian or in a plain folder. */
  mapKind?: 'obsidian' | 'folder'
  /** Keep-warm and check-ins run between these local hours. */
  activeHours: [number, number]
  directorModel: string
  /** Set once the user has answered the one-time offer of Auto mode (or chose a model themselves). Never set on load. */
  autoOffered?: boolean
  /** The Director's effort: lower answers faster. */
  directorEffort: string
  /** Model a lead starts on when the Director does not choose one. */
  leadModel: string
  /** Remote Control name for the Director; empty = not connected. */
  remoteName: string
  /** The user's own always-ask rules, on top of the built-in ones (a live database, a shop's API). */
  rules: Rule[]
  /** Windows voice for spoken replies; empty = the system default. */
  voice: string
  /** Vaults Jarvis may use, each read only or read and write. A read-only one is enforced by the guard hook. */
  vaults?: Vault[]
  /** The Director may merge a worktree lead's branch into main alone when every check holds (src/main/directorMerge.ts). Off unless exactly true. */
  directorMerges?: boolean
  /** Leads and everything they start run below normal priority. On unless exactly false; read at each lead start. */
  leadsLowPriority?: boolean
  /** How many heavy check, test and build runs go at once across all leads; the rest wait (hooks/slot.mjs). Default 2 (also when not a number), 0 = off; read at each lead start. */
  heavyRuns?: number
  /** Most leads running at once on one project, the main-checkout lead included; a start above it queues. Default 2 (also when not a positive whole number); read at each start. */
  leadsPerProject?: number
  /** Most leads running at once across all projects; a start above it queues. Default 4 (also when not a positive whole number); read at each start. */
  maxLeads?: number
  /** No new lead starts and new heavy runs wait while free memory is low or the CPU stays busy (resourceWatch.ts). false = off. Defaults 4 GB, 90 %, 60 s, also for a bad value; read at each sample. */
  resourceHold?: false | { minFreeGb?: number; maxCpuPercent?: number; cpuSeconds?: number }
  /** When the sweep calls a lead's sub-agents runaway: more running at once than maxAtOnce (default 6), or nested deeper than maxDepth (default 1 = only the lead starts them). Read at each sweep. */
  subAgentLimits?: { maxAtOnce?: number; maxDepth?: number }
  /**
   * Where Jarvis holds work to keep a reserve of the plan: percent of the 5-hour and weekly limits, whole numbers 50 to 98.
   * Left out = learned from usage (planGuard.ts). `fiveWindPct`/`weekWindPct`: where winding down starts, set by the user,
   * a whole number from 1 up to the line; left out = at the line.
   */
  planReserve?: { fivePct?: number; weekPct?: number; fiveWindPct?: number; weekWindPct?: number }
  /** The weekday morning market brief: when, and whether it is said aloud. Left out = on, 07:30, the PC's time zone. */
  brief?: { enabled: boolean; time: string; timeZone: string; speak: boolean; days?: number[]; weekly?: boolean; recapDay?: number; wake?: boolean }
  /** Jarvis's own Discord bot, which direct-messages the user. The bot token is not here: it is kept encrypted in the data folder (discordToken.ts). */
  discord?: { userId?: string; enabled?: boolean }
  /** Everyday desk commands (the time, inbox count, apps) are answered by code with no model (voiceCommands.ts). On unless exactly false. */
  voiceCommands?: boolean
  /** Apps "open X" and "close X" work on (appControl.ts, docs/voice-commands.md). A bad entry is skipped when read, never a problem with the profile. */
  apps?: AppEntry[]
  /** Extra symbols the daily market archive saves, besides holdings, SPY and QQQ. A bad entry is skipped when read, never a problem with the profile. */
  archiveSymbols?: string[]
  /** Files whose text is added to the morning brief's and weekly recap's data (brief.ts inputsText). Without `pattern`, `path` is a .md, .txt or .csv file; with it, `path` is a folder and the newest file matching (`*`, `?`) is used. Older than `maxAgeHours` reads n/a. A bad entry reads n/a in the brief, never a problem with the profile. */
  briefInputs?: { path: string; pattern?: string; maxAgeHours?: number }[]
}

const lowPath = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
/** Whether `p` is `dir` or inside it (Windows spelling, any case). */
export const isUnder = (p: string, dir: string): boolean => {
  const a = lowPath(p)
  const b = lowPath(dir)
  return !!b && (a === b || a.startsWith(b + '\\'))
}

/** Models the Claude Code CLI takes by alias, with the trade-off shown in Settings. */
export const MODELS = [
  { id: 'auto', label: 'Auto', note: 'A quick Sonnet voice answers everyday asks; project work goes to a Fable Director.' },
  { id: 'fable', label: 'Fable', note: 'Most capable; uses your plan limits fastest.' },
  { id: 'opus', label: 'Opus', note: 'Strong reasoning; heavy on plan limits.' },
  { id: 'sonnet', label: 'Sonnet', note: 'Balanced: capable and much lighter on limits.' },
  { id: 'haiku', label: 'Haiku', note: 'Fastest and lightest; for simple, well-defined work.' }
]

export const EFFORTS = ['low', 'medium', 'high']

export const profileFile = (dataDir: string): string => join(dataDir, 'profile.json')

/** The user's Obsidian vaults, from Obsidian's own list (only those that still exist). */
export function obsidianVaults(appData = process.env.APPDATA ?? ''): string[] {
  try {
    const list = JSON.parse(readFileSync(join(appData, 'obsidian', 'obsidian.json'), 'utf8')) as { vaults?: Record<string, { path?: string }> }
    return Object.values(list.vaults ?? {})
      .map((v) => v.path ?? '')
      .filter((p) => p && existsSync(p))
  } catch {
    return []
  }
}

export function defaultProfile(dataDir: string, home = homedir()): Profile {
  return { name: '', projectsRoot: join(home, 'projects'), mapDir: join(dataDir, 'map'), activeHours: [8, 23], directorModel: 'auto', directorEffort: 'medium', leadModel: 'sonnet', remoteName: 'Jarvis', rules: [], voice: '', archiveSymbols: [], briefInputs: [] }
}

/** Whether to offer Auto once: a profile saved before Auto existed keeps its old model and has no marker. */
export const autoOfferDue = (p: Pick<Profile, 'directorModel' | 'autoOffered'>): boolean => p.directorModel !== 'auto' && !p.autoOffered

/** The profile after the user answers the Auto offer: yes switches the model; either way the marker is set. */
export const answerAutoOffer = (p: Profile, yes: boolean): Profile => ({ ...p, directorModel: yes ? 'auto' : p.directorModel, autoOffered: true })

/** Problems with a profile, empty when it is usable. */
export function check(p: Profile): string[] {
  const errors: string[] = []
  if (!p.name.trim() || p.name.length > 40 || /[\r\n{}]/.test(p.name)) errors.push('a name of 1 to 40 characters')
  if (!p.projectsRoot.trim()) errors.push('a projects folder')
  if (!p.mapDir.trim()) errors.push('a folder for the project map')
  if (!MODELS.some((m) => m.id === p.directorModel)) errors.push('a Director model from the list')
  if (!MODELS.some((m) => m.id === p.leadModel && m.id !== 'auto')) errors.push('a lead model from the list')
  if (!EFFORTS.includes(p.directorEffort)) errors.push('an effort of low, medium or high')
  const [a, b] = p.activeHours
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > 24 || a >= b) errors.push('active hours such as 8 to 23')
  for (const v of p.vaults ?? []) {
    if (!v.path?.trim() || /[\r\n]/.test(v.path)) errors.push('a folder for each vault')
    else if (v.access !== 'read' && v.access !== 'write') errors.push(`read or write access for ${v.path}`)
    else if (v.access === 'read' && isUnder(p.mapDir, v.path)) errors.push(`a project map outside the read-only vault ${v.path}`)
  }
  if (p.brief) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.brief.time ?? '')) errors.push('a brief time such as 07:30')
    try {
      if (p.brief.timeZone) new Intl.DateTimeFormat('en-GB', { timeZone: p.brief.timeZone })
    } catch {
      errors.push('a time zone such as Europe/London for the brief')
    }
  }
  if (p.discord?.userId !== undefined && !/^\d{17,20}$/.test(p.discord.userId)) errors.push('a Discord user ID of 17 to 20 digits')
  for (const r of p.rules) {
    try {
      RegExp(r.pattern, 'i')
    } catch {
      errors.push(`a valid pattern for "${r.reason}"`)
    }
  }
  return errors
}

/** Keeps only the reserve lines that are whole numbers from 50 to 98; a bad one is dropped, not guessed at. */
export function cleanPlanReserve(p: Profile): Profile {
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 50 && n <= 98
  const r = p.planReserve as { fivePct?: unknown; weekPct?: unknown; fiveWindPct?: unknown; weekWindPct?: unknown } | undefined
  const { planReserve: _drop, ...rest } = p
  if (!r || typeof r !== 'object') return rest
  // A wind-down point is a whole number from 1 up to its line (98 when the line is not set).
  const wind = (n: unknown, line: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= (ok(line) ? line : 98)
  const kept = {
    ...(ok(r.fivePct) ? { fivePct: r.fivePct } : {}),
    ...(ok(r.weekPct) ? { weekPct: r.weekPct } : {}),
    ...(wind(r.fiveWindPct, r.fivePct) ? { fiveWindPct: r.fiveWindPct } : {}),
    ...(wind(r.weekWindPct, r.weekPct) ? { weekWindPct: r.weekWindPct } : {})
  }
  return Object.keys(kept).length ? { ...rest, planReserve: kept } : rest
}

/** The lead limits as Settings shows them: the profile's whole numbers of 1 or more, else the defaults 2 and 4. */
export function leadLimits(p: Pick<Profile, 'leadsPerProject' | 'maxLeads'>): { leadsPerProject: number; maxLeads: number } {
  const ok = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : dflt)
  return { leadsPerProject: ok(p.leadsPerProject, 2), maxLeads: ok(p.maxLeads, 4) }
}

/** Saves new lead limits (whole numbers of 1 or more) and, once saved, updates `p` itself, the object core reads at each start. Returns the problems, empty when saved. */
export function setLeadLimits(dataDir: string, p: Profile, perProject: unknown, max: unknown): string[] {
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1
  if (!whole(perProject) || !whole(max)) return ['whole numbers of 1 or more for the lead limits']
  const next = { ...p, leadsPerProject: perProject, maxLeads: max }
  const errors = saveProfile(dataDir, next)
  if (!errors.length) Object.assign(p, next)
  return errors
}

export function loadProfile(dataDir: string): Profile | null {
  const file = profileFile(dataDir)
  if (!existsSync(file)) return null
  try {
    const p = cleanPlanReserve({ ...defaultProfile(dataDir), ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Profile>) })
    return check(p).length ? null : p
  } catch {
    return null
  }
}

/** Before setup overwrites a profile that cannot be used, keeps it as profile.json.bak. */
export function backupBadProfile(dataDir: string): void {
  const file = profileFile(dataDir)
  if (existsSync(file) && !loadProfile(dataDir)) copyFileSync(file, `${file}.bak`)
}

export function saveProfile(dataDir: string, p: Profile): string[] {
  const errors = check(p)
  if (errors.length) return errors
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(profileFile(dataDir), JSON.stringify(p, null, 2), { mode: 0o600 })
  return []
}

/** Fills {{name}} and {{projectsRoot}} in a template. */
export function render(template: string, p: Profile): string {
  return template.replace(/\{\{\s*name\s*\}\}/g, p.name).replace(/\{\{\s*projectsRoot\s*\}\}/g, p.projectsRoot)
}

/** Writes the Director and lead prompts for this user into the data folder; returns their paths. */
export function writePrompts(repoDir: string, dataDir: string, p: Profile): { director: string; lead: string; front: string } {
  const dir = join(dataDir, 'prompts')
  mkdirSync(dir, { recursive: true })
  const out = { director: join(dir, 'director.md'), lead: join(dir, 'lead.md'), front: join(dir, 'front.md') }
  // The response rules (director/responses.md) go with both voices the user hears.
  const rulesFile = join(repoDir, 'director', 'responses.md')
  const rules = existsSync(rulesFile) ? `\n\n${readFileSync(rulesFile, 'utf8')}` : ''
  if (existsSync(join(repoDir, 'director', 'front.md'))) writeFileSync(out.front, render(readFileSync(join(repoDir, 'director', 'front.md'), 'utf8') + rules, p))
  const vaults = vaultNote(p)
  writeFileSync(out.director, render(readFileSync(join(repoDir, 'director', 'prompt.md'), 'utf8') + rules + vaults, p))
  // The shell rules (director/shell-rules.md) tell a lead what the guard refuses; the class-id comments are for the test.
  const shellFile = join(repoDir, 'director', 'shell-rules.md')
  const shell = existsSync(shellFile) ? `\n\n${readFileSync(shellFile, 'utf8').replace(/ *<!-- guard: [\w-]+ -->/g, '').trim()}\n` : ''
  const mapNote = `\n\nThe project map folder (${p.mapDir}) is read only for leads: the guard refuses any change there. The Director updates it; put a change you want in your progress note.`
  writeFileSync(out.lead, render(readFileSync(join(repoDir, 'director', 'lead.md'), 'utf8') + mapNote + shell + vaults, p))
  return out
}

/** The vaults section of the Director's and leads' prompts; empty when there are none. */
export function vaultNote(p: Profile): string {
  const vs = p.vaults ?? []
  if (!vs.length) return ''
  const lines = vs.map((v) => `- ${v.path}: ${v.access === 'read' ? 'read only (the guard refuses any change there)' : 'read and write'}`)
  return `\n\n## Vaults\nThe user's notes. Read a vault's home or index note first, and only when the task needs what it holds.\n${lines.join('\n')}\n`
}

/** Writes the user's extra always-ask rules and read-only vaults where the guard hook reads them; returns the path.
 * Project folders inside a read-only vault stay writable (`except`), so their own leads can work. */
export function writeRules(dataDir: string, p: Profile, projectFolders: string[] = [], appDir?: string): string {
  const file = join(dataDir, 'rules.json')
  const readOnly = (p.vaults ?? [])
    .filter((v) => v.access === 'read')
    .map((v) => ({ kind: 'readonly', reason: `The vault ${v.path}`, dir: v.path, except: projectFolders.filter((f) => isUnder(f, v.path)) }))
  // The project map and Jarvis's own data folder: read only for leads and their helpers (`leads`), so a lead cannot approve its own actions.
  const ownFolders = [
    { kind: 'readonly', leads: true, reason: `The project map ${p.mapDir}`, dir: p.mapDir, except: [] },
    { kind: 'readonly', leads: true, reason: `Jarvis's data folder ${dataDir}`, dir: dataDir, except: [] }
  ]
  // The rules and the approvals themselves: read only for every session (no `leads`), so none can drop a rule or approve its own action.
  // The guard process writes approvals.json itself (not a tool call), so this does not touch it.
  const ownFiles = ['rules.json', 'approvals.json'].map((n) => ({ kind: 'readonly', reason: `Jarvis's ${n}`, dir: join(dataDir, n), except: [], mentionBlocks: true }))
  // An installed copy's program folder: read only for every session (no `leads`), so none can edit the hooks or the app.
  // No session runs in it (the Director has its own folder), so a bare word is never taken for a path in it (`mentionBlocks`).
  // The per-session settings folder (hooks and env of every session): core writes it with fs, so this does not touch it.
  const sessions = { kind: 'readonly', reason: "Jarvis's session settings", dir: join(dataDir, 'sessions'), except: [], mentionBlocks: true }
  const program = appDir ? [{ kind: 'readonly', reason: `Jarvis's installed program folder ${appDir}`, dir: appDir, except: [], mentionBlocks: true }] : []
  writeFileSync(file, JSON.stringify([...p.rules, ...readOnly, ...ownFolders, ...ownFiles, sessions, ...program], null, 2))
  return file
}

/** A first map for a new user: the repository's example vault, copied once. */
export function seedMap(repoDir: string, p: Profile): void {
  if (existsSync(join(p.mapDir, 'Projects'))) return
  mkdirSync(p.mapDir, { recursive: true })
  cpSync(join(repoDir, 'map.example'), p.mapDir, { recursive: true })
}
