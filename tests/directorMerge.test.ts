import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aloneCheck, fullChecks, protectedPaths, reviewClear } from '../src/main/directorMerge.ts'

const GOOD_CHECKS = 'npm run check passed, 42 of 42 tests passed'
const GOOD_REVIEW = 'one opus review, no open blockers'
const good = { enabled: true, liveUsers: 'no', checksLine: GOOD_CHECKS, reviewLine: GOOD_REVIEW, files: ['src/renderer/src/orb.ts'], shaMatches: true, repeated: false, declined: false, links: [] as string[] | null, secrets: [] as string[] | null }

test('fullChecks refuses any skipped, todo or cancelled word', () => {
  assert.equal(fullChecks('5 of 5 tests passed, 40 skipped').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, 2 todo').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, skipped').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, 0 skipped, 3 cancelled').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, 10 skipped').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, 0 skipped').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, skipped: 0').ok, false)
  assert.equal(fullChecks('5 of 5 tests passed, 3 skipped: 0').ok, false)
})

test('reviewClear refuses later, will, tbd, todo, wip and partial', () => {
  for (const l of ['will review later; no blockers', 'review: no blockers, tbd', 'review done, no blockers, to-do: docs', 'review wip, no blockers', 'partial review, no blockers', 'review: no blockers, todo: more']) assert.equal(reviewClear(l).ok, false, l)
})

test('protectedPaths covers the whole .claude folder, .mcp.json, more sources, root scripts, secret names and odd names', () => {
  const all = ['.claude/agents/builder.md', '.claude/skills/x/SKILL.md', '.claude/commands/y.md', '.mcp.json', 'sub/.mcp.json', 'src/main/transcript.ts', 'src/main/delivery.ts', 'run.cmd', 'x.bat', 'go.ps1', 'build.sh', '.env', 'config/server.pem', 'a/id.key', 'a"b.txt', 'a\\b.txt', 'a\u0001b.txt', 'café.txt', '"quoted".txt']
  assert.deepEqual(protectedPaths(all), all)
  assert.deepEqual(protectedPaths(['docs/build.sh', 'src/a.txt']), [])
  const nested = ['sub/.claude/settings.json', 'pkg/hooks/x.mjs', 'a/b/.githooks/pre-commit', 'pkg/.github/workflows/ci.yml', 'pkg/director/prompt.md']
  assert.deepEqual(protectedPaths(nested), nested)
})

test('aloneCheck refuses a moved branch, a repeated line, a declined commit, links and secrets', () => {
  const why = (o: object): string => {
    const r = aloneCheck({ ...good, ...o })
    assert.ok(!r.ok)
    return r.why
  }
  assert.match(why({ shaMatches: false }), /not at the commit/)
  assert.match(why({ shaMatches: undefined }), /not at the commit/)
  assert.match(why({ repeated: true }), /more than one/)
  assert.match(why({ repeated: undefined }), /more than one/)
  assert.match(why({ declined: true }), /already said No/)
  assert.match(why({ declined: undefined }), /already said No/)
  assert.match(why({ links: null }), /file modes/)
  assert.match(why({ links: ['ln'] }), /symlink or submodule \(ln\)/)
  assert.match(why({ secrets: null }), /could not run/)
  assert.match(why({ secrets: ['x'] }), /secret scan found 1 finding/)
})

test('fullChecks passes when every test passed', () => {
  assert.deepEqual(fullChecks(GOOD_CHECKS), { ok: true })
  assert.deepEqual(fullChecks('typecheck ok, 3 of 3 TESTS PASSED, 10 of 10 tests pass'), { ok: true })
  assert.deepEqual(fullChecks('ok, 1 of 1 test passed'), { ok: true })
})

test('fullChecks refuses a line without "N of N tests passed"', () => {
  for (const l of [null, '', 'all checks passed', 'passed, 42 tests passed']) assert.equal(fullChecks(l).ok, false)
  const r = fullChecks('all checks passed')
  assert.ok(!r.ok && /N of N tests passed/.test(r.why))
})

test('fullChecks refuses a count that is short, zero or mixed', () => {
  const r = fullChecks('checks passed, 41 of 42 tests passed')
  assert.ok(!r.ok && /41 of 42/.test(r.why))
  assert.equal(fullChecks('passed, 0 of 0 tests passed').ok, false)
  assert.equal(fullChecks('passed, 5 of 5 tests passed, 3 of 4 tests passed').ok, false)
})

test('fullChecks refuses skip, fail and negation words', () => {
  for (const l of ['passed, 42 of 42 tests passed, 2 skipped', 'passed, 42 of 42 tests passed, lint failed', 'not run, 42 of 42 tests passed', 'none', 'n/a']) assert.equal(fullChecks(l).ok, false)
})

test('reviewClear passes a review with no blockers', () => {
  assert.deepEqual(reviewClear('one opus review, no open blockers'), { ok: true })
  assert.deepEqual(reviewClear('reviewer pass: 0 blockers'), { ok: true })
  assert.deepEqual(reviewClear('Review done, zero remaining blockers'), { ok: true })
})

test('reviewClear fails closed', () => {
  for (const l of [null, '', 'none', 'n/a', 'no review yet, no open blockers', '2 blockers open', 'review pending', 'review found blockers, fixing', 'no open blockers', 'review skipped, no blockers', 'review: no blockers, tests failed']) {
    assert.equal(reviewClear(l).ok, false, String(l))
  }
})

test('protectedPaths keeps guard, approval, grant, secret, push, merge and director files', () => {
  const all = ['hooks/guard.mjs', 'HOOKS\\GUARD.MJS', 'src/main/push.ts', 'src/main/grants.ts', 'src/main/secretScan.ts', 'director/prompt.md', 'CLAUDE.md', 'docs/CLAUDE.md', '.claude/settings.json', 'src/main/core.ts', 'src/main/directorMerge.ts', 'src/shared/mergeChoices.ts']
  assert.deepEqual(protectedPaths(all), all)
})

test('protectedPaths covers the listed names, folders and a leading ./', () => {
  const more = ['./src/main/core.ts', '.claude/hooks/x.py', '.githooks/pre-commit', '.claude/settings.local.json', 'sub/AGENTS.md', 'a/b/.gitattributes', '.gitmodules', 'CLAUDE.local.md', 'src/renderer/src/Inbox.tsx', 'src/main/connectors/keys.ts', 'src/preload/index.ts']
  assert.deepEqual(protectedPaths(more), more)
})

test('protectedPaths keeps install files, check settings, session starters and scripts', () => {
  const more = ['package.json', 'web/package.json', 'package-lock.json', 'a/.npmrc', 'tsconfig.json', 'tsconfig.node.json', 'vite.config.ts', 'electron.vite.config.mjs', '.oxlintrc.json', '.oxlintrc.local.json', '.github/workflows/ci.yml', 'scripts/gate.ts', 'scripts/check-personal.mjs', 'src/main/host.ts', 'src/main/status.ts', 'src/main/brief.ts', 'src/main/postWatcher.ts', 'src/main/waiting.ts', 'src/main/run.ts', 'src/main/jobs.ts', 'src/main/voiceConfirm.ts', 'src/main/discordGateway.ts', 'src/main/remoteControl.ts']
  assert.deepEqual(protectedPaths(more), more)
})

test('protectedPaths keeps the restart code and its scripts', () => {
  const all = ['src/main/restart.ts', 'scripts/restart.ts', 'scripts/buildStamp.ts']
  assert.deepEqual(protectedPaths(all), all)
})

test('root-only check settings are not protected deeper down', () => {
  assert.deepEqual(protectedPaths(['src/tsconfig.json', 'docs/x.config.js', 'src/main/hostess.ts']), [])
})

test('protectedPaths leaves ordinary files', () => {
  const plain = ['src/renderer/src/orb.ts', 'tests/orb.test.ts', 'docs/notes.md']
  assert.deepEqual(protectedPaths(plain), [])
  assert.deepEqual(protectedPaths([...plain, 'src/main/push.ts']), ['src/main/push.ts'])
})

test('aloneCheck passes a fully good input', () => {
  assert.deepEqual(aloneCheck(good), { ok: true })
})

test('aloneCheck needs the profile setting to be exactly true', () => {
  for (const enabled of [undefined, false, 'true', 1, null]) {
    const r = aloneCheck({ ...good, enabled })
    assert.ok(!r.ok && /directorMerges/.test(r.why), String(enabled))
  }
})

test('aloneCheck needs live users to be exactly "no"', () => {
  for (const liveUsers of ['yes', 'unknown', 'No ', 'NO', undefined, null, '']) assert.equal(aloneCheck({ ...good, liveUsers }).ok, false, String(liveUsers))
})

test('aloneCheck refuses weak checks and review', () => {
  assert.equal(aloneCheck({ ...good, checksLine: 'passed, 41 of 42 tests passed' }).ok, false)
  assert.equal(aloneCheck({ ...good, checksLine: null }).ok, false)
  assert.equal(aloneCheck({ ...good, reviewLine: 'review pending' }).ok, false)
  assert.equal(aloneCheck({ ...good, reviewLine: null }).ok, false)
})

test('aloneCheck refuses unknown or empty file lists and names protected files', () => {
  const nul = aloneCheck({ ...good, files: null })
  assert.ok(!nul.ok && /could not be read/.test(nul.why))
  assert.equal(aloneCheck({ ...good, files: [] }).ok, false)
  const r = aloneCheck({ ...good, files: ['src/main/orb.ts', 'hooks/guard.mjs', 'src/main/push.ts'] })
  assert.ok(!r.ok && /hooks\/guard\.mjs, src\/main\/push\.ts/.test(r.why) && !/orb\.ts/.test(r.why))
  const many = aloneCheck({ ...good, files: Array.from({ length: 7 }, (_, i) => `src/main/grant${i}.ts`) })
  assert.ok(!many.ok && /grant4\.ts\b/.test(many.why) && !/grant5\.ts/.test(many.why))
})
