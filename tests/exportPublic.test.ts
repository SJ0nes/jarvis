import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scripts = join(import.meta.dirname, '..', 'scripts')
const base = mkdtempSync(join(tmpdir(), 'jarvis-export-'))
after(() => rmSync(base, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Someone Else', '-c', 'user.email=someone@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8'
  }).trim()
const put = (dir: string, rel: string, text: string): void => {
  const p = join(dir, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
}

const source = join(base, 'source')
mkdirSync(source)
git(source, 'init', '-q', '-b', 'main')
put(source, 'keep.txt', 'kept\n')
put(source, 'private/notes.txt', 'private\n')
put(source, '.gitignore', 'ignored.txt\n')
put(source, '.gitattributes', 'private export-ignore\n')
git(source, 'add', '--all')
git(source, 'commit', '-q', '-m', 'one')
put(source, 'more.txt', 'more\n')
git(source, 'add', '--all')
git(source, 'commit', '-q', '-m', 'two')
put(source, 'ignored.txt', 'ignored\n')
put(source, 'untracked.txt', 'untracked\n')

const runExport = (out: string, ...extra: string[]) =>
  spawnSync('node', [join(source, 'scripts', 'export-public.mjs'), '--ref', 'HEAD', '--out', out, ...extra], { cwd: source, encoding: 'utf8' })

test('export is one commit by the generic identity, from the commit only', () => {
  const out = join(base, 'out1')
  // run the real script file against the fixture repo by copying nothing: it reads the repo it lives in, so use a copy of it
  const r = runInFixture(out)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(git(out, 'rev-list', '--count', 'HEAD'), '1')
  assert.equal(git(out, 'log', '-1', '--format=%an|%ae|%cn|%ce|%s'), 'Jarvis contributors|jarvis@example.com|Jarvis contributors|jarvis@example.com|Initial public release')
  assert.equal(existsSync(join(out, '.git', 'objects', 'info', 'alternates')), false)
  assert.equal(existsSync(join(out, 'keep.txt')), true)
  assert.equal(existsSync(join(out, 'more.txt')), true)
  assert.equal(existsSync(join(out, 'ignored.txt')), false)
  assert.equal(existsSync(join(out, 'untracked.txt')), false)
  assert.equal(existsSync(join(out, 'private')), false)
})

test('refuses when out already exists and leaves it untouched', () => {
  const out = join(base, 'out2')
  mkdirSync(out)
  put(out, 'mine.txt', 'mine\n')
  const r = runInFixture(out)
  assert.equal(r.status, 1)
  assert.equal(existsSync(join(out, '.git')), false)
  assert.equal(existsSync(join(out, 'mine.txt')), true)
})

test('PERSONAL_TERMS_FILE makes check-personal fail on a term', () => {
  const repo = join(base, 'terms-repo')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  copyFileSync(join(scripts, 'check-personal.mjs'), join(repo, 'scripts', 'check-personal.mjs'))
  put(repo, 'a.txt', 'hello zorkmid world\n')
  git(repo, 'add', '--all')
  const termsFile = join(base, 'terms.txt')
  writeFileSync(termsFile, 'zorkmid\n')
  const run = (env: Record<string, string>) =>
    spawnSync('node', ['scripts/check-personal.mjs'], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } })
  assert.equal(run({ PERSONAL_TERMS_FILE: '' }).status, 0)
  const bad = run({ PERSONAL_TERMS_FILE: termsFile })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /zorkmid/)
})

// A fresh fixture repo holding the real export and check scripts, a fixed old commit time, and the given tracked files.
function makeFixture(name: string, files: Record<string, string>, untracked: Record<string, string> = {}): string {
  const repo = join(base, name)
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, '.claude', 'hooks'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  copyFileSync(join(scripts, 'export-public.mjs'), join(repo, 'scripts', 'export-public.mjs'))
  copyFileSync(join(scripts, 'check-personal.mjs'), join(repo, 'scripts', 'check-personal.mjs'))
  copyFileSync(join(scripts, '..', '.claude', 'hooks', 'check_secrets.py'), join(repo, '.claude', 'hooks', 'check_secrets.py'))
  for (const [rel, text] of Object.entries({ ...files, ...untracked })) put(repo, rel, text)
  git(repo, 'add', '-f', '--', 'scripts', '.claude/hooks', ...Object.keys(files))
  const when = '2020-01-02T03:04:05 +0900'
  execFileSync('git', ['-c', 'user.name=Someone Else', '-c', 'user.email=someone@example.org', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture'], {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when }
  })
  return repo
}
const exportFrom = (repo: string, out: string, env: Record<string, string> = {}, ...extra: string[]) =>
  spawnSync('node', [join(repo, 'scripts', 'export-public.mjs'), '--out', out, ...extra], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } })

test('no personal-terms file stops the export before anything is written, unless --no-terms', () => {
  const repo = makeFixture('noterms', { 'a.txt': 'hi\n' })
  const out = join(base, 'noterms-out')
  const r = exportFrom(repo, out)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /personal-terms/)
  assert.equal(existsSync(out), false)
  const ok = exportFrom(repo, join(base, 'noterms-out2'), {}, '--no-terms')
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout + ok.stderr, /warning/i)
})

test('inherited GIT_* variables (GIT_DIR, GIT_CONFIG_COUNT hooksPath) do not reach the export', () => {
  const repo = makeFixture('gitenv', { 'a.txt': 'hi\n' })
  const hooks = join(base, 'gitenv-hooks')
  const marker = join(base, 'gitenv-marker')
  put(hooks, 'post-commit', `#!/bin/sh\ntouch "${marker.replace(/\\/g, '/')}"\n`)
  const headBefore = git(repo, 'rev-parse', 'HEAD')
  const indexBefore = git(repo, 'ls-files', '-s')
  const out = join(base, 'gitenv-out')
  const r = exportFrom(
    repo,
    out,
    {
      GIT_DIR: join(repo, '.git'),
      GIT_INDEX_FILE: join(repo, '.git', 'index'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: hooks
    },
    '--no-terms'
  )
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(existsSync(marker), false)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore)
  assert.equal(git(repo, 'ls-files', '-s'), indexBefore)
  assert.equal(git(out, 'rev-list', '--count', 'HEAD'), '1')
})

test('an older --ref is checked with the source repo scripts, not the exported copies', () => {
  const repo = makeFixture('oldref', { 'a.txt': 'hello zorkmid\n' }, { '.personal-terms': 'zorkmid\n' })
  // the committed (old) checker passes everything; the working folder holds the real one
  const real = join(repo, 'scripts', 'check-personal.mjs')
  writeFileSync(real, 'process.exit(0)\n')
  git(repo, 'add', 'scripts/check-personal.mjs')
  git(repo, 'commit', '-q', '-m', 'weak checker')
  copyFileSync(join(scripts, 'check-personal.mjs'), real)
  const r = exportFrom(repo, join(base, 'oldref-out'), {}, '--ref', 'HEAD')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout + r.stderr, /zorkmid/)
})

test('a tracked forbidden path at any depth is refused, with no .git left', () => {
  for (const [i, bad] of ['sub/.env.local', 'voice/models/m.bin', 'pkg/__pycache__/x.pyc', '.venv-x/a.txt', 'dist/a.js', '.claude/settings.local.json'].entries()) {
    const repo = makeFixture(`forbid-${i}`, { 'a.txt': 'hi\n', [bad]: 'x\n' })
    const out = join(base, `forbid-out-${i}`)
    const r = exportFrom(repo, out, {}, '--no-terms')
    assert.equal(r.status, 1, `${bad}: ${r.stderr}`)
    assert.match(r.stderr, /forbidden path/)
    assert.equal(existsSync(join(out, '.git')), false)
  }
  const ok = makeFixture('forbid-ok', { 'a.txt': 'hi\n', 'sub/.env.example': 'X=\n' })
  const r = exportFrom(ok, join(base, 'forbid-ok-out'), {}, '--no-terms')
  assert.equal(r.status, 0, r.stderr + r.stdout)
})

test('a failed check exits 1 and removes the .git it made, keeping the files', () => {
  const repo = makeFixture('failcheck', { 'a.txt': 'hello zorkmid world\n' }, { '.personal-terms': 'zorkmid\n' })
  const out = join(base, 'failcheck-out')
  const r = exportFrom(repo, out)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout + r.stderr, /zorkmid/)
  assert.match(r.stderr, /\.git folder was removed/)
  assert.equal(existsSync(join(out, '.git')), false)
  assert.equal(existsSync(join(out, 'a.txt')), true)
})

test('a hostile global git config adds no hook, and the commit time is the source time in UTC', () => {
  const repo = makeFixture('hostile', { 'a.txt': 'hi\n' })
  const tpl = join(base, 'hostile-template')
  const marker = join(base, 'hostile-marker')
  put(tpl, 'hooks/post-commit', `#!/bin/sh\ntouch "${marker.replace(/\\/g, '/')}"\n`)
  put(tpl, 'hooks/pre-commit', '#!/bin/sh\nexit 1\n')
  const cfg = join(base, 'hostile.gitconfig')
  writeFileSync(cfg, `[init]\n\ttemplateDir = ${tpl.replace(/\\/g, '/')}\n[core]\n\tautocrlf = true\n\thooksPath = ${join(tpl, 'hooks').replace(/\\/g, '/')}\n`)
  const out = join(base, 'hostile-out')
  const r = exportFrom(repo, out, { GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '0' }, '--no-terms')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(join(out, '.git', 'hooks', 'post-commit')), false)
  assert.equal(existsSync(join(out, '.git', 'hooks', 'pre-commit')), false)
  const secs = git(repo, 'show', '-s', '--format=%ct', 'HEAD')
  assert.equal(git(out, 'log', '-1', '--format=%ad', '--date=raw'), `${secs} +0000`)
  assert.equal(git(out, 'log', '-1', '--format=%cd', '--date=raw'), `${secs} +0000`)
})

test('a file name holding a term makes check-personal fail', () => {
  const repo = join(base, 'name-repo')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  copyFileSync(join(scripts, 'check-personal.mjs'), join(repo, 'scripts', 'check-personal.mjs'))
  put(repo, 'notes-zorkmid/a.txt', 'clean\n')
  git(repo, 'add', '--all')
  const termsFile = join(base, 'name-terms.txt')
  writeFileSync(termsFile, 'zorkmid\n')
  const run = (env: Record<string, string>) =>
    spawnSync('node', ['scripts/check-personal.mjs'], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } })
  assert.equal(run({ PERSONAL_TERMS_FILE: '' }).status, 0)
  const bad = run({ PERSONAL_TERMS_FILE: termsFile })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /notes-zorkmid\/a\.txt: the file path holds the personal term "zorkmid"/)
})

// export-public.mjs finds the repo from its own location, so run a copy placed in the fixture's scripts folder.
function runInFixture(out: string) {
  const dir = join(source, 'scripts')
  if (!existsSync(join(dir, 'export-public.mjs'))) {
    mkdirSync(dir, { recursive: true })
    copyFileSync(join(scripts, 'export-public.mjs'), join(dir, 'export-public.mjs'))
    git(source, 'add', 'scripts/export-public.mjs')
    git(source, 'commit', '-q', '-m', 'script')
  }
  return runExport(out, '--no-check')
}
