// Writes a clean public copy of this project to a new folder as a fresh git repo with one commit, then checks it.
// Only `git archive <commit>` is extracted (never the working folder), so untracked and git-ignored files stay out and
// `export-ignore` lines in the archived commit's .gitattributes are honoured.
// Run: node scripts/export-public.mjs [--ref <ref>] [--out <dir>] [--no-check]
//   ref defaults to HEAD; out defaults to <parent of the repo>/jarvis-public and must not exist yet.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const ref = opt('--ref') ?? 'HEAD'
const out = resolve(opt('--out') ?? join(dirname(root), 'jarvis-public'))
const noCheck = args.includes('--no-check')

const die = (msg) => {
  console.error(`export-public: ${msg}`)
  process.exit(1)
}
const exists = (p) => {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

// Git here ignores the user's own setup: global and system config come from an empty file in a temp folder this run
// makes (and removes on exit), so no template, hook, filter or alias of theirs can touch the export.
const tmp = mkdtempSync(join(tmpdir(), 'jarvis-export-git-'))
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))
const emptyConfig = join(tmp, 'empty.gitconfig')
writeFileSync(emptyConfig, '')
const emptyTemplate = join(tmp, 'template')
mkdirSync(emptyTemplate)
// Every inherited GIT_* variable is dropped (GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_COUNT/KEY/VALUE ... from a hook could
// aim git at the source repo or set a hooks path); only the ones set below and per call reach git and the checks.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
const isolated = { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_SYSTEM: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' }

const IDENTITY = { name: 'Jarvis contributors', email: 'jarvis@example.com' }
const git = (cwd, gitArgs, env = {}) =>
  execFileSync('git', ['-c', `user.name=${IDENTITY.name}`, '-c', `user.email=${IDENTITY.email}`, '-c', 'commit.gpgsign=false', ...gitArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...baseEnv, ...isolated, ...env }
  }).trim()

let sha
try {
  sha = git(root, ['rev-parse', '--verify', `${ref}^{commit}`])
} catch {
  die(`cannot resolve ref "${ref}"`)
}
if (exists(out)) die(`${out} already exists; nothing was written. Choose a new --out.`)

// The terms file: in this folder, else in the main checkout (a worktree has none of its own). Without one the personal-term
// check would silently do nothing, so stop before writing anything unless --no-terms says to go on.
let termsFile
if (!noCheck) {
  const here = join(root, '.personal-terms')
  if (existsSync(here)) termsFile = here
  else {
    try {
      const main = dirname(resolve(root, git(root, ['rev-parse', '--git-common-dir'])))
      if (existsSync(join(main, '.personal-terms'))) termsFile = join(main, '.personal-terms')
    } catch {
      // no main checkout found: handled below
    }
  }
  if (!termsFile) {
    if (!args.includes('--no-terms')) die('no .personal-terms file in this folder or the main checkout, so personal terms cannot be checked; nothing was written. Make one, or pass --no-terms to go on without it.')
    console.warn('export-public: warning: no .personal-terms file, so personal terms are NOT checked (only user folders and email addresses).')
  }
}

mkdirSync(out, { recursive: true })
const archive = spawnSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', sha], {
  cwd: root,
  maxBuffer: 1 << 30,
  env: { ...baseEnv, ...isolated }
})
if (archive.status !== 0) die(`git archive failed: ${archive.stderr?.toString()}`)
const untar = spawnSync('tar', ['-x', '-f', '-'], { cwd: out, input: archive.stdout })
if (untar.status !== 0) die(`tar failed: ${untar.stderr?.toString()}`)

const forbidden = [
  'docs/progress.md', 'CLAUDE.local.md', '.personal-terms', '.scratch', 'map', 'spikes/work', '.impeccable',
  '.claude/worktrees', '.claude/skills/clean-user-facing-text', '.claude/skills/remove-ai-marks', 'node_modules', 'out',
  '.claude/settings.local.json', 'voice/models', 'out-previous', 'dist',
  // third-party skills, left out until their licence is confirmed (.gitattributes)
  '.claude/skills/MATT-POCOCK-SKILLS.md', ...['grill-me', 'grilling', 'handoff', 'implement-spec', 'retro', 'tdd', 'to-tickets', 'writing-for-agents'].map((s) => `.claude/skills/${s}`)
]
const present = forbidden.filter((p) => exists(join(out, p)))
// pattern entries: .env* at any depth (but .env.example), __pycache__ at any depth, top-level .venv*
const walk = (dir, rel) => {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name
    if (d.name.startsWith('.env') && d.name !== '.env.example') present.push(r)
    else if (d.name === '__pycache__') present.push(r)
    else if (!rel && d.name.startsWith('.venv')) present.push(r)
    else if (d.isDirectory() && !d.isSymbolicLink()) walk(join(dir, d.name), r)
  }
}
walk(out, '')
if (present.length) die(`forbidden path(s) in the export, left in ${out} for inspection: ${[...new Set(present)].join(', ')}`)

// The repo below is the only thing this run makes in `out`; on any failed check its .git goes, so nothing can be pushed.
const dropRepo = (why) => {
  rmSync(join(out, '.git'), { recursive: true, force: true })
  console.error(`export-public: ${why}\n  The .git folder was removed so nothing can be pushed. The files are left in ${out} for inspection.`)
  process.exit(1)
}

// Fixed author and commit time (the source commit's, in UTC), so no local time zone shows and the export can be reproduced.
const when = `${git(root, ['show', '-s', '--format=%ct', sha])} +0000`
const env = {
  GIT_AUTHOR_NAME: IDENTITY.name,
  GIT_AUTHOR_EMAIL: IDENTITY.email,
  GIT_COMMITTER_NAME: IDENTITY.name,
  GIT_COMMITTER_EMAIL: IDENTITY.email,
  GIT_AUTHOR_DATE: when,
  GIT_COMMITTER_DATE: when
}
try {
  git(out, ['init', '-q', '-b', 'main', `--template=${emptyTemplate}`])
  git(out, ['add', '--all'], env)
  git(out, ['commit', '-q', '--no-verify', '-m', 'Initial public release'], env)
  const commit = git(out, ['rev-parse', 'HEAD'])
  const fileCount = git(out, ['ls-files']).split('\n').filter(Boolean).length

  // Self-check: every path in the export has the same blob id as in the source commit.
  const blobs = (cwd, rev) => {
    const map = new Map()
    for (const line of git(cwd, ['ls-tree', '-r', '-z', rev]).split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t')
      map.set(line.slice(tab + 1), line.slice(0, tab).split(' ')[2])
    }
    return map
  }
  const sourceBlobs = blobs(root, sha)
  const differ = [...blobs(out, commit)].filter(([p, id]) => sourceBlobs.get(p) !== id).map(([p]) => p)
  if (differ.length) dropRepo(`blob check FAILED, these paths differ from the source commit: ${differ.slice(0, 50).join(', ')}`)

  let failed = false
  if (!noCheck) {
    // The source repo's own current copies of the checks run against the export, so an older --ref still gets today's checks.
    const checkEnv = { ...baseEnv, ...isolated, CHECK_PERSONAL_ROOT: out }
    if (termsFile) checkEnv.PERSONAL_TERMS_FILE = termsFile
    else delete checkEnv.PERSONAL_TERMS_FILE
    const personal = spawnSync('node', [join(root, 'scripts', 'check-personal.mjs')], { cwd: out, env: checkEnv, encoding: 'utf8' })
    console.log(`check-personal: ${personal.status === 0 ? 'passed' : 'FAILED'}\n${personal.stdout}${personal.stderr}`)
    // pre-push style input: one ref with no remote counterpart, so every commit is scanned
    const secrets = spawnSync('python', [join(root, '.claude', 'hooks', 'check_secrets.py'), '--pushed'], {
      cwd: out,
      encoding: 'utf8',
      env: { ...baseEnv, ...isolated },
      input: `refs/heads/main ${commit} refs/heads/main ${'0'.repeat(40)}\n`
    })
    console.log(`check_secrets: ${secrets.status === 0 ? 'passed' : 'FAILED'}\n${secrets.stdout}${secrets.stderr}`)
    failed = personal.status !== 0 || secrets.status !== 0 || personal.error != null || secrets.error != null
  }

  if (failed) dropRepo('a check failed (see above)')
  console.log(`export-public: ${out}\n  commit ${commit}\n  ${fileCount} files`)
} catch (e) {
  dropRepo(`error after the repo was made: ${e?.message ?? e}`)
}
