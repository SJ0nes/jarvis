// The Director's push. Leads never push; the Director does, with this. A hard problem (bad name, detached HEAD, no
// origin, a remote that is ahead, nothing to push, a failed command) pushes nothing and offers no approval. Otherwise the
// push goes at once only when the repo is private, the map says no live users and the secret scan is clean; if any of the
// three fails the result says so and the caller files an inbox approval. Never forced, repo hooks off, no shell. It pushes
// the exact checked commit to the one checked push URL.
import { execFile } from 'node:child_process'
import { describeFinding, scanLog } from './secretScan.ts'

export interface Run { ok: boolean; out: string; err: string; /** The process exit code when it failed. */ code?: number | string | null }
export interface PushRunners {
  git(folder: string, args: string[]): Promise<Run>
  gh(folder: string, args: string[]): Promise<Run>
}

export type PushResult =
  | { kind: 'pushed'; text: string; branch: string; from: string; to: string; count: number; remote: string }
  | { kind: 'refused'; text: string }
  | { kind: 'needs-approval'; text: string; failed: string[]; branch: string; sha: string; from: string; count: number; remote: string }

/** A remote URL without its user or token (user:token@, token@). */
export function cleanUrl(url: string): string {
  return url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1')
}

/** Any URL inside a message, without its credentials. */
const redact = (s: string): string => s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1')

const short = (s: string): string => s.slice(0, 7)
const refuse = (text: string): PushResult => ({ kind: 'refused', text: `Not pushed: ${text}` })
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`
const firstLine = (s: string): string => redact(s).replace(/\s+/g, ' ').trim().slice(0, 300)

function realRun(file: string, timeout: number): (folder: string, args: string[]) => Promise<Run> {
  return (folder, args) =>
    new Promise((done) => {
      execFile(file, args, { cwd: folder, timeout, windowsHide: true, maxBuffer: 200 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, out, errOut) => {
        done({ ok: !err, out: String(out ?? ''), err: String(errOut ?? '') || (err ? String(err.message) : ''), code: err ? (err as { code?: number | string }).code ?? null : 0 })
      })
    })
}

/** git and gh run for real (execFile, no shell, with timeouts). */
export function realRunners(): PushRunners {
  return { git: realRun('git', 120_000), gh: realRun('gh', 30_000) }
}

interface Ready {
  branch: string
  sha: string
  /** The one push URL with credentials removed: what is shown, logged and compared. */
  remote: string
  /** The same URL as git has it; only ever handed to git. */
  url: string
  /** Remote tip, or null for a branch the remote does not have yet. */
  tip: string | null
  count: number
  /** The git range arguments naming the commits to push. */
  range: string[]
}

/** The checks every push needs, approved or not. A string is the reason to refuse. */
async function prepare(r: PushRunners, folder: string, given: string | undefined, expectSha?: string, expectRemote?: string): Promise<Ready | string> {
  // git rewrites a literal URL again on ls-remote and push, so any rewrite rule could send the push elsewhere than the checks looked.
  const rewrites = await r.git(folder, ['config', '--get-regexp', '^url\\..*\\.(push)?insteadof$'])
  if (rewrites.ok ? rewrites.out.trim() !== '' : rewrites.out.trim() !== '' || rewrites.code !== 1) {
    return rewrites.ok || rewrites.out.trim() ? 'the repo rewrites URLs (url.*.insteadOf or pushInsteadOf), which could send the push elsewhere than checked.' : `git config could not be read for URL rewrite rules (${firstLine(rewrites.err)}).`
  }
  let branch = given
  if (branch === undefined) {
    const head = await r.git(folder, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (!head.ok) return `git could not read the current branch (${firstLine(head.err)}).`
    branch = head.out.trim()
    if (!branch || branch === 'HEAD') return 'HEAD is detached; check out a branch first.'
  }
  if (branch.startsWith('-') || /[:+\s]|\.\./.test(branch)) return `the branch name "${branch.slice(0, 60)}" is not allowed.`
  if (!(await r.git(folder, ['check-ref-format', '--branch', branch])).ok) return `"${branch.slice(0, 60)}" is not a valid branch name.`
  const ref = `refs/heads/${branch}`
  const tipOfLocal = await r.git(folder, ['rev-parse', '--verify', ref])
  const sha = tipOfLocal.out.trim()
  if (!tipOfLocal.ok || !sha) return `there is no local branch ${branch}.`
  if (expectSha !== undefined && sha !== expectSha) return `${branch} has moved since it was approved (now ${short(sha)}, approved ${short(expectSha)}).`
  // git push uses the push URL (pushurl, pushInsteadOf), not the fetch URL: ask for exactly that, and push to it directly.
  const pushUrls = await r.git(folder, ['remote', 'get-url', '--push', '--all', 'origin'])
  if (!pushUrls.ok) return 'there is no remote named origin.'
  const urls = pushUrls.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (!urls.length) return 'there is no remote named origin.'
  if (urls.length > 1) return `origin has more than one push URL (${urls.length}); exactly one is needed.`
  const url = urls[0]
  if (url.startsWith('-')) return 'the push URL of origin is not allowed.'
  const remote = cleanUrl(url)
  if (expectRemote !== undefined && remote !== expectRemote) return `the push URL of origin changed since it was approved (now ${remote.slice(0, 200)}).`
  const listed = await r.git(folder, ['ls-remote', '--heads', url])
  if (!listed.ok) return `origin could not be read (${firstLine(listed.err)}).`
  const tips: { sha: string; ref: string }[] = []
  for (const line of listed.out.split(/\r?\n/)) {
    const m = /^([0-9a-f]{40})\s+(\S+)\s*$/.exec(line.trim())
    if (m) tips.push({ sha: m[1], ref: m[2] })
  }
  const tip = tips.find((t) => t.ref === ref)?.sha ?? null
  if (tip && !(await r.git(folder, ['merge-base', '--is-ancestor', tip, sha])).ok) return `the remote has commits the local branch lacks; never forced. Fetch and merge or rebase first.`
  let range: string[]
  if (tip) range = [`${tip}..${sha}`]
  else {
    // A new branch: everything the remote does not already hold, by its own branch tips (not local tracking refs). A tip
    // this repo lacks is left out, which only widens the range.
    const known: string[] = []
    for (const t of [...new Set(tips.map((x) => x.sha))].slice(0, 100)) if ((await r.git(folder, ['cat-file', '-e', `${t}^{commit}`])).ok) known.push(t)
    range = known.length ? [sha, '--not', ...known] : [sha]
  }
  const counted = await r.git(folder, ['rev-list', '--count', ...range])
  const count = Number(counted.out.trim())
  if (!counted.ok || !Number.isInteger(count)) return `git could not count the commits to push (${firstLine(counted.err)}).`
  if (count === 0) return `nothing to push on ${branch}.`
  return { branch, sha, remote, url, tip, count, range }
}

async function send(r: PushRunners, folder: string, p: Ready): Promise<PushResult> {
  // The exact checked commit, to the checked URL, with the repo's own hooks off.
  const run = await r.git(folder, ['push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', p.url, `${p.sha}:refs/heads/${p.branch}`])
  if (!run.ok) return refuse(`the push command failed (${firstLine(run.err || run.out)}).`)
  const from = p.tip ? short(p.tip) : 'new'
  const to = short(p.sha)
  return { kind: 'pushed', text: `Pushed ${p.branch} ${from}..${to} (${plural(p.count, 'commit')}) to origin ${p.remote}`, branch: p.branch, from, to, count: p.count, remote: p.remote }
}

/** The Director's own push: at once when private, no live users and a clean scan; otherwise a needs-approval result. */
export async function pushBranch(r: PushRunners, input: { folder: string; branch?: string; liveUsers?: string | null; /** The user is away: only a work branch goes, never main, master or the remote's default. */ away?: boolean }): Promise<PushResult> {
  const p = await prepare(r, input.folder, input.branch)
  if (typeof p === 'string') return refuse(p)
  const failed: string[] = []

  if (input.away) {
    if (/^(main|master)$/i.test(p.branch)) failed.push(`away: ${p.branch} is main or master, which is never pushed while the user is away`)
    const head = await r.git(input.folder, ['ls-remote', '--symref', p.url, 'HEAD'])
    const def = head.ok ? /^ref:\s*refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(head.out)?.[1] : undefined
    if (!def) failed.push(`away: the remote's default branch could not be read (${firstLine(head.err) || 'no usable answer from git'}), so it cannot be ruled out`)
    else if (def === p.branch || def.toLowerCase() === p.branch.toLowerCase()) failed.push(`away: ${p.branch} is the remote's default branch, which is never pushed while the user is away`)
  }

  const vis = await r.gh(input.folder, ['repo', 'view', p.remote, '--json', 'visibility'])
  let visibility = ''
  try {
    visibility = String((JSON.parse(vis.out) as { visibility?: unknown }).visibility ?? '')
  } catch {
    /* unreadable */
  }
  if (!vis.ok || !visibility) failed.push(`not known to be private: the repo's visibility could not be read (${firstLine(vis.err) || 'no usable answer from gh'})`)
  else if (visibility.toUpperCase() !== 'PRIVATE') failed.push(`not private: gh says ${visibility.slice(0, 20)}`)

  if (input.liveUsers !== 'no') failed.push(`live users: the map says ${input.liveUsers ? `"${String(input.liveUsers).slice(0, 40)}"` : 'nothing'} (only "no" pushes without asking)`)

  const log = await r.git(input.folder, ['log', '-p', '-m', '--no-color', '--no-textconv', '--no-ext-diff', '--text', '--src-prefix=a/', '--dst-prefix=b/', '--format=%H', ...p.range])
  if (!log.ok) failed.push(`secret scan could not run (${firstLine(log.err) || 'git log failed'})`)
  else {
    const found = scanLog(log.out)
    if (found.length) failed.push(`secret scan: ${plural(found.length, 'finding')}: ${found.slice(0, 5).map(describeFinding).join('; ')}${found.length > 5 ? `; and ${found.length - 5} more` : ''}`)
  }

  if (!failed.length) return send(r, input.folder, p)
  const from = p.tip ? short(p.tip) : 'new'
  return {
    kind: 'needs-approval',
    text: `Not pushed: ${p.branch} (${from}..${short(p.sha)}, ${plural(p.count, 'commit')}) to origin ${p.remote} needs the user's approval because ${failed.join(' | ')}`,
    failed, branch: p.branch, sha: p.sha, from, count: p.count, remote: p.remote
  }
}

/** The user said Yes: push only if the branch still points at the approved commit and is still a fast-forward of the remote. */
export async function pushApproved(r: PushRunners, input: { folder: string; branch: string; sha: string; remote: string }): Promise<PushResult> {
  const p = await prepare(r, input.folder, input.branch, input.sha, input.remote)
  return typeof p === 'string' ? refuse(p) : send(r, input.folder, p)
}
