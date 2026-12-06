import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const posix = (p: string): string => p.replace(/\\/g, '/')
const base = mkdtempSync(join(tmpdir(), 'jarvis-cache-'))
const gitId = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
const IGNORE = 'node_modules/\n.vite/\n.next/\ndist/\nbuild/\ncoverage/\n__pycache__/\n.pytest_cache/\n.ruff_cache/\n'
let n = 0

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...gitId, ...args], { stdio: 'ignore' })
}
function put(file: string, text = 'x'): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}
/** A fresh project that is a git repo with a committed .gitignore (default: covering every cache name). */
function newProject(ignore = IGNORE): string {
  const project = join(base, 'p' + ++n)
  mkdirSync(project, { recursive: true })
  execFileSync('git', ['init', '-q', project])
  put(join(project, '.gitignore'), ignore)
  put(join(project, 'src', 'a.ts'))
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'root')
  return project
}
function dropLink(p: string): void {
  try {
    unlinkSync(p)
  } catch {
    try {
      rmdirSync(p)
    } catch {
      // not there
    }
  }
}

function ask(project: string, command: string): { allow: boolean; key?: string; reason?: string } {
  const event = { tool_name: 'Bash', tool_input: { command }, cwd: project, session_id: 'sess-cache' }
  return decide(event, join(base, 'approvals.json'), undefined, { project, sessionId: 'sess-cache' })
}
function runs(project: string, command: string): void {
  assert.equal(ask(project, command).allow, true, command)
}
function asks(project: string, command: string): void {
  const d = ask(project, command)
  assert.equal(d.allow, false, command)
  assert.match(String(d.key), /^[0-9a-f]{16}$/, command)
}
const plain = (p: string): boolean => /^[A-Za-z0-9._+@,=:/-]+$/.test(posix(p))

test('a build cache git does not know runs without asking', () => {
  const p = newProject()
  put(join(p, 'node_modules', '.vite', 'deps', 'x.js'))
  put(join(p, 'dist', 'out.js'))
  put(join(p, 'coverage', 'lcov.info'))
  put(join(p, '.pytest_cache', 'v', 'c'))
  put(join(p, '.next', 'cache', 'c'))
  runs(p, 'rm -rf node_modules/.vite')
  runs(p, `rm -rf "${posix(join(p, 'dist'))}"`)
  runs(p, 'rm -r coverage .pytest_cache')
  if (plain(p)) runs(p, `cd ${posix(p)} && rm -rf .next`)
})

test('a cache inside a worktree runs', () => {
  const p = newProject()
  const wt = join(p, '.claude', 'worktrees', 'w1')
  execFileSync('git', ['-C', p, 'worktree', 'add', '-q', '--detach', wt])
  put(join(wt, 'dist', 'out.js'))
  put(join(wt, 'node_modules', 'm', 'i.js'))
  runs(p, `rm -rf "${posix(join(wt, 'dist'))}"`)
  runs(p, `rm -rf "${posix(join(wt, 'node_modules'))}"`)
  asks(p, `rm -rf "${posix(join(wt, 'src'))}"`)
  rmSync(join(p, '.claude'), { recursive: true, force: true })
})

test('a cache with tracked or un-ignored work asks', () => {
  const p = newProject()
  put(join(p, 'dist', 'a'))
  git(p, 'add', '-f', 'dist/a')
  git(p, 'commit', '-q', '-m', 'tracked cache')
  asks(p, 'rm -rf dist')
  asks(p, 'rm -rf DIST')

  const q = newProject('dist/*\n!dist/keep.txt\n')
  put(join(q, 'dist', 'out.js'))
  runs(q, 'rm -rf dist')
  put(join(q, 'dist', 'keep.txt'))
  asks(q, 'rm -rf dist')
})

test('a target that is not a cache folder or not in the project asks', () => {
  const p = newProject()
  put(join(p, '.next', 'types', 't.ts'))
  put(join(p, 'dist', 'o.js'))
  const outside = join(base, 'outside-' + n)
  put(join(outside, 'dist', 'o.js'))
  asks(p, 'rm -rf .next/types')
  asks(p, 'rm -rf src')
  asks(p, `rm -rf "${posix(join(outside, 'dist'))}"`)
  asks(p, `rm -rf "${posix(p)}"`)
  asks(p, 'rm -rf dis*')
  asks(p, 'rm -rf dist; rm -rf src')
  asks(p, 'rm -rf dist src')
  asks(p, 'rm -rf dist/')
  asks(p, 'rm -rf ../dist')
})

test('a cache-named folder inside the repo metadata asks: git lists nothing there, so ls-files proves nothing', () => {
  const p = newProject()
  put(join(p, '.git', 'build', 'o.js'))
  put(join(p, '.git', 'modules', 'm', 'dist', 'o.js'))
  asks(p, 'rm -rf .git/build')
  asks(p, 'rm -rf .GIT/build')
  asks(p, 'rm -rf .git/modules/m/dist')
})

test('a link in the way or inside a cache asks', () => {
  const p = newProject()
  const outside = join(base, 'outside-links-' + n)
  put(join(outside, 'dist', 'o.js'))
  put(join(p, 'dist', 'o.js'))
  const parent = join(p, 'lnk')
  const inner = join(p, 'dist', 'link')
  try {
    symlinkSync(outside, parent, 'junction')
    if (!lstatSync(parent).isSymbolicLink()) return
    asks(p, 'rm -rf lnk/dist')
    symlinkSync(outside, inner, 'junction')
    asks(p, 'rm -rf dist')
    assert.equal(lstatSync(join(outside, 'dist', 'o.js')).isFile(), true)
  } catch (e) {
    if ((e as { code?: string }).code === 'EPERM') return
    throw e
  } finally {
    dropLink(inner)
    dropLink(parent)
  }
})

test('a nested checkout asks, and so does a repo whose config could run code', () => {
  const p = newProject()
  put(join(p, 'dist', 'o.js'))
  put(join(p, 'pkg', 'dist', 'o.js'))
  execFileSync('git', ['init', '-q', join(p, 'pkg')])
  asks(p, 'rm -rf pkg/dist')
  execFileSync('git', ['init', '-q', join(p, 'dist', 'inner')])
  asks(p, 'rm -rf dist')
  rmSync(join(p, 'dist', 'inner'), { recursive: true, force: true })
  runs(p, 'rm -rf dist')

  execFileSync('git', ['-C', p, 'config', 'filter.x.clean', 'cat'])
  asks(p, 'rm -rf dist')
  execFileSync('git', ['-C', p, 'config', '--unset', 'filter.x.clean'])
  execFileSync('git', ['-C', p, 'config', 'include.path', 'nowhere'])
  asks(p, 'rm -rf dist')
})
