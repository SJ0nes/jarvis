// When the Director may merge a worktree lead's branch into main without asking the user: only when every condition
// holds. Pure: no files, no git; the caller reads the profile, the map, the report and the branch's changed files.
// Anything unclear, missing or odd means "ask the user". Guard, approval, grant, secret, push and merge code never merges alone.
import { checksPassed } from './reportForm.ts'
import { pathRule } from './secretScan.ts'

type Verdict = { ok: true } | { ok: false; why: string }

/** Every "a of b tests passed" in the checks line must show a === b and b > 0. */
export function fullChecks(line: string | null): Verdict {
  const base = checksPassed(line)
  if (!base.ok) return base
  const found = [...String(line).matchAll(/\b(\d+) of (\d+) tests? pass(?:ed|es)?\b/gi)]
  const bad = found.find((m) => m[1] !== m[2] || Number(m[2]) <= 0)
  if (!found.length) return { ok: false, why: 'the checks line does not show every test run, as "N of N tests passed"' }
  if (bad) return { ok: false, why: `the checks line shows ${bad[1]} of ${bad[2]} tests passed, not every test` }
  // Skipped, todo and cancelled tests are not "every test": any such word refuses, even with a zero count.
  if (/\b(?:skip\w*|to-?do|cancell?ed)\b/i.test(String(line))) return { ok: false, why: 'the checks line mentions skipped, todo or cancelled tests, so not every test ran' }
  return { ok: true }
}

/** The `review:` line of a done report: a review happened and no blocker is left. Fails closed. */
export function reviewClear(line: string | null): Verdict {
  const t = (line ?? '').trim()
  const no = /\b(no|0|zero) (open |remaining |unfixed |outstanding )?blockers?\b/gi
  if (!/\breview/i.test(t) || !new RegExp(no.source, 'i').test(t)) return { ok: false, why: `the review line does not say a review found no open blockers: "${t.slice(0, 100)}"` }
  if (/\b(not|no|none|didn'?t|never|skip\w*|pending|todo|to-do|later|will|tbd|wip|partial\w*|unfixed|open|remaining|outstanding|fail\w*|n\/a|blocked)\b/i.test(t.replace(no, ' '))) return { ok: false, why: `the review line has a negation, a pending item or an open blocker: "${t.slice(0, 100)}"` }
  return { ok: true }
}

/** Any path containing one of these words: guard, approval, grant, secret, push, merge, token, credential, permission and always-ask code. */
const PROTECTED_WORDS = /(guard|approv|grant|secret|push|merge|token|credential|permission|always-?ask)/i
/** Folders of hooks (the guard and the commit checks) and the prompts that tell the Director and leads how to behave. */
const PROTECTED_DIRS = ['scripts/']
/** These folders are protected as a path segment at any depth. */
const PROTECTED_SEGMENT = /(^|\/)(\.claude|\.githooks|hooks|\.github|director)\//
/** Instruction, git-behaviour and tool-config files, protected at any depth by name. */
const PROTECTED_NAMES = ['claude.md', 'claude.local.md', 'agents.md', '.gitattributes', '.gitmodules', 'package.json', 'package-lock.json', '.npmrc', '.mcp.json']
/** Root-level scripts a check or a hook could run. */
const PROTECTED_SCRIPT = /^[^/]*\.(cmd|bat|ps1|sh)$/
/** Root-level files that decide what "checks passed" means (type, lint and build settings); a change could make any check pass. */
const PROTECTED_ROOT = /^(tsconfig[^/]*\.json|[^/]*\.config\.[cm]?[jt]s|\.oxlintrc[^/]*)$/
/** Core, profile, away, report-form, project, worktree, git-state, Discord, key, entry-point, always-ask wording and inbox files: the merge rule itself and what feeds it. */
const PROTECTED_SOURCES = [
  'src/main/core.ts', 'src/main/director.ts', 'src/main/profile.ts', 'src/main/away.ts', 'src/main/awaySettings.ts',
  'src/main/reportForm.ts', 'src/main/projects.ts', 'src/main/leadWorktree.ts', 'src/main/gitState.ts',
  'src/main/discordPin.ts', 'src/main/discordInbound.ts', 'src/main/connectors/keys.ts', 'src/main/index.ts',
  'src/preload/index.ts', 'src/shared/question.ts', 'src/shared/inboxButtons.ts',
  'src/renderer/src/Inbox.tsx', 'src/renderer/src/Settings.tsx', 'src/main/transcript.ts', 'src/main/delivery.ts'
]
/** Files that start sessions or write their settings and hooks, and those that confirm or relay the user's words. */
const PROTECTED_SESSION = ['host', 'status', 'brief', 'postWatcher', 'waiting', 'run', 'jobs', 'voiceConfirm', 'discordGateway', 'remoteControl', 'restart'].map((n) => `src/main/${n}.ts`)

/** The changed files (repo-relative) that keep the merge with the user. */
export function protectedPaths(files: string[]): string[] {
  return files.filter((f) => {
    // A quote, backslash, control or non-ASCII character in a name: git may have quoted or re-encoded it, so fail closed.
    if (typeof f !== 'string' || /[^\x20-\x7e]|["\\]/.test(f) || pathRule(f) !== null) return true
    const p = f.replace(/^\.\//, '').toLowerCase()
    const name = p.slice(p.lastIndexOf('/') + 1)
    return PROTECTED_WORDS.test(p) || PROTECTED_DIRS.some((d) => p.startsWith(d)) || PROTECTED_SEGMENT.test(p) || PROTECTED_NAMES.includes(name) || PROTECTED_ROOT.test(p) || PROTECTED_SCRIPT.test(p) || [...PROTECTED_SOURCES, ...PROTECTED_SESSION].some((s) => s.toLowerCase() === p)
  })
}

/** Whether the Director may merge alone: the profile allows it, no live users, full checks, a clear review, no protected file. */
export function aloneCheck(o: {
  enabled: unknown
  liveUsers: string | null | undefined
  checksLine: string | null
  reviewLine: string | null
  files: string[] | null
  /** The branch tip is the commit the done report described. */
  shaMatches: boolean
  /** `checks:` or `review:` appears more than once in that report. */
  repeated: boolean
  /** The user already said No to merging this branch (until a merge of it is approved). */
  declined: boolean
  /** Paths whose old or new mode is 120000 (symlink) or 160000 (submodule); null when unread. */
  links: string[] | null
  /** Secret-scan findings in the branch's commits; null when the scan could not run. */
  secrets: string[] | null
}): Verdict {
  if (o.enabled !== true) return { ok: false, why: 'Director merges are off in the profile (directorMerges)' }
  if (o.liveUsers !== 'no') return { ok: false, why: `live users: the map says ${o.liveUsers ? `"${String(o.liveUsers).slice(0, 40)}"` : 'nothing'} (only "no" merges without asking)` }
  const c = fullChecks(o.checksLine)
  if (!c.ok) return c
  const r = reviewClear(o.reviewLine)
  if (!r.ok) return r
  if (!Array.isArray(o.files) || !o.files.length) return { ok: false, why: Array.isArray(o.files) ? 'the branch changes no files' : "the branch's changed files could not be read" }
  const prot = protectedPaths(o.files)
  if (prot.length) return { ok: false, why: `the branch changes protected files (${prot.slice(0, 5).join(', ')}${prot.length > 5 ? `, and ${prot.length - 5} more` : ''}): guard, approval, grant, secret, push or always-ask code stays with the user` }
  if (o.shaMatches !== true) return { ok: false, why: 'the branch is not at the commit the done report described (it moved, or the report was not read)' }
  if (o.repeated !== false) return { ok: false, why: 'the done report has more than one checks: or review: line' }
  if (!Array.isArray(o.links)) return { ok: false, why: "the branch's file modes could not be read" }
  if (o.links.length) return { ok: false, why: `the branch adds or changes a symlink or submodule (${o.links.slice(0, 5).join(', ')})` }
  if (!Array.isArray(o.secrets)) return { ok: false, why: 'the secret scan of the branch could not run' }
  if (o.secrets.length) return { ok: false, why: `the secret scan found ${o.secrets.length} ${o.secrets.length === 1 ? 'finding' : 'findings'} in the branch's commits` }
  if (o.declined !== false) return { ok: false, why: 'the user already said No to merging this branch (until a merge of it is approved)' }
  return { ok: true }
}
