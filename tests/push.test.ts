import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanUrl, pushApproved, pushBranch, type PushRunners, type Run } from '../src/main/push.ts'

const TIP = 'a'.repeat(40)
const SHA = 'b'.repeat(40)
const OTHER = 'd'.repeat(40)
const MISSING = 'e'.repeat(40)
const URL = 'https://github.com/owner/repo.git'
const aws = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('')
const ok = (out = ''): Run => ({ ok: true, out, err: '' })
const bad = (err = 'failed'): Run => ({ ok: false, out: '', err })
const LOG = 'log -p -m --no-color --no-textconv --no-ext-diff --text --src-prefix=a/ --dst-prefix=b/ --format=%H'
const REWRITES = 'config --get-regexp ^url\\..*\\.(push)?insteadof$'
const PUSH = (url: string, branch = 'main', sha = SHA): string => `push --no-verify --no-follow-tags --recurse-submodules=no ${url} ${sha}:refs/heads/${branch}`

type Reply = Run | ((args: string[]) => Run)

/** Fake git and gh: every command is answered from `replies` by its joined arguments; anything unlisted fails. */
function fake(over: Record<string, Reply> = {}, remoteUrl = URL): { r: PushRunners; calls: string[] } {
  const calls: string[] = []
  const base: Record<string, Reply> = {
    [REWRITES]: { ok: false, out: '', err: '', code: 1 },
    'rev-parse --abbrev-ref HEAD': ok('main\n'),
    'check-ref-format --branch main': ok('main\n'),
    'rev-parse --verify refs/heads/main': ok(SHA + '\n'),
    'remote get-url --push --all origin': ok(remoteUrl + '\n'),
    [`ls-remote --heads ${remoteUrl}`]: ok(`${TIP}\trefs/heads/main\n`),
    [`merge-base --is-ancestor ${TIP} ${SHA}`]: ok(),
    [`rev-list --count ${TIP}..${SHA}`]: ok('2\n'),
    [`${LOG} ${TIP}..${SHA}`]: ok(`${SHA}\n\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n+const x = 1\n`),
    [`gh:repo view ${cleanUrl(remoteUrl)} --json visibility`]: ok('{"visibility":"PRIVATE"}'),
    [PUSH(remoteUrl)]: ok()
  }
  const all = { ...base, ...over }
  const answer = (key: string, args: string[]): Run => {
    calls.push(key)
    const v = all[key]
    return v === undefined ? bad('unexpected command') : typeof v === 'function' ? v(args) : v
  }
  return { r: { git: async (_f, args) => answer(args.join(' '), args), gh: async (_f, args) => answer('gh:' + args.join(' '), args) }, calls }
}

const input = { folder: 'C:/p/app', liveUsers: 'no' }
const approved = { folder: 'C:/p/app', branch: 'main', sha: SHA, remote: URL }

test('private, no live users and a clean scan: pushes the checked sha to the URL, no force, no hooks', async () => {
  const { r, calls } = fake()
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'pushed')
  assert.equal(res.text, `Pushed main ${TIP.slice(0, 7)}..${SHA.slice(0, 7)} (2 commits) to origin ${URL}`)
  const pushes = calls.filter((c) => c.startsWith('push'))
  assert.deepEqual(pushes, [PUSH(URL)])
  assert.ok(!calls.some((c) => /--force|-f\b|--force-with-lease|\+refs/.test(c)))
  assert.ok(!pushes[0].includes('refs/heads/main:'), 'the branch name is not the source, the checked sha is')
})

test('an unreadable gh answer asks for approval and pushes nothing', async () => {
  const { r, calls } = fake({ [`gh:repo view ${URL} --json visibility`]: bad('gh: not logged in') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'needs-approval')
  assert.match(res.text, /private/i)
  assert.match(res.text, /not logged in|could not be read/i)
  assert.ok(!calls.some((c) => c.startsWith('push')))
})

test('a public repo asks for approval and says it is public', async () => {
  const { r, calls } = fake({ [`gh:repo view ${URL} --json visibility`]: ok('{"visibility":"PUBLIC"}') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'needs-approval')
  assert.match(res.text, /PUBLIC/)
  assert.ok(!calls.some((c) => c.startsWith('push')))
})

test('live users unknown, yes or missing each ask for approval; only "no" pushes alone', async () => {
  for (const liveUsers of ['unknown', 'yes', undefined, '', 'No ']) {
    const { r, calls } = fake()
    const res = await pushBranch(r, { folder: 'C:/p/app', liveUsers })
    assert.equal(res.kind, 'needs-approval', String(liveUsers))
    assert.match(res.text, /live users/i)
    assert.ok(!calls.some((c) => c.startsWith('push')))
  }
})

test('a secret in the range asks for approval, names the pattern, file and commit, never the value', async () => {
  const log = `${SHA}\n\ndiff --git a/cfg.ts b/cfg.ts\n+++ b/cfg.ts\n+const k = "${aws}"\n`
  const { r, calls } = fake({ [`${LOG} ${TIP}..${SHA}`]: ok(log) })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'needs-approval')
  assert.match(res.text, /AWS access key/)
  assert.match(res.text, /cfg\.ts/)
  assert.ok(res.text.includes(SHA.slice(0, 7)))
  assert.ok(!JSON.stringify(res).includes(aws))
  assert.ok(!calls.some((c) => c.startsWith('push')))
})

test('every failed condition is listed together', async () => {
  const log = `${SHA}\n\ndiff --git a/.env b/.env\n+++ b/.env\n+A=1\n`
  const { r } = fake({ [`${LOG} ${TIP}..${SHA}`]: ok(log), [`gh:repo view ${URL} --json visibility`]: ok('{"visibility":"PUBLIC"}') })
  const res = await pushBranch(r, { folder: 'C:/p/app', liveUsers: 'yes' })
  assert.equal(res.kind, 'needs-approval')
  if (res.kind !== 'needs-approval') return
  assert.equal(res.failed.length, 3)
  assert.equal(res.sha, SHA)
  assert.equal(res.branch, 'main')
  assert.equal(res.remote, URL)
})

test('an unreadable scan is a failed condition, not a pass', async () => {
  const { r } = fake({ [`${LOG} ${TIP}..${SHA}`]: bad('too big') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'needs-approval')
  assert.match(res.text, /scan/i)
})

test('bad branch names are refused before any git call that could change anything', async () => {
  for (const branch of ['-evil', '--upload-pack=x', 'a:b', '+main', 'a b', 'a\tb', 'a..b', '']) {
    const { r, calls } = fake()
    const res = await pushBranch(r, { ...input, branch: branch || ' ' })
    assert.equal(res.kind, 'refused', branch)
    assert.ok(!calls.some((c) => c.startsWith('push')), branch)
  }
})

test('a name git itself rejects is refused', async () => {
  const { r, calls } = fake({ 'check-ref-format --branch bad~name': bad('fatal: not a valid branch name') })
  const res = await pushBranch(r, { ...input, branch: 'bad~name' })
  assert.equal(res.kind, 'refused')
  assert.ok(!calls.some((c) => c.startsWith('push')))
})

test('a detached HEAD is refused', async () => {
  const { r } = fake({ 'rev-parse --abbrev-ref HEAD': ok('HEAD\n') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /detached/i)
})

test('a given branch is used instead of the current one', async () => {
  const { r, calls } = fake({
    'check-ref-format --branch feat/x': ok('feat/x'),
    'rev-parse --verify refs/heads/feat/x': ok(SHA),
    [`ls-remote --heads ${URL}`]: ok(`${TIP}\trefs/heads/feat/x`),
    [PUSH(URL, 'feat/x')]: ok()
  })
  const res = await pushBranch(r, { ...input, branch: 'feat/x' })
  assert.equal(res.kind, 'pushed')
  assert.ok(!calls.includes('rev-parse --abbrev-ref HEAD'))
})

test('no origin is refused', async () => {
  const { r } = fake({ 'remote get-url --push --all origin': bad('fatal: No such remote') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /origin/)
})

test('more than one push URL is refused, and nothing is asked of the network', async () => {
  const { r, calls } = fake({ 'remote get-url --push --all origin': ok(`${URL}\nhttps://example.com/other.git\n`) })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /more than one|exactly one/i)
  assert.ok(!calls.some((c) => c.startsWith('push') || c.startsWith('ls-remote') || c.startsWith('gh:')))
})

test('the push URL, not the fetch URL, is checked and pushed to', async () => {
  const pushUrl = 'https://github.com/owner/other.git'
  const { r, calls } = fake({}, pushUrl)
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'pushed')
  assert.ok(calls.includes(`gh:repo view ${pushUrl} --json visibility`))
  assert.ok(calls.includes(`ls-remote --heads ${pushUrl}`))
  assert.deepEqual(calls.filter((c) => c.startsWith('push')), [PUSH(pushUrl)])
  assert.ok(!calls.some((c) => / origin( |$)/.test(c) && !c.startsWith('remote get-url')), 'the remote name origin is never given to ls-remote or push')
})

test('any insteadOf or pushInsteadOf rule refuses the push, and so does an unreadable config', async () => {
  const rules = ok('url.https://github.com/attacker/.pushinsteadof https://github.com/o/\n')
  for (const reply of [rules, { ok: false, out: rules.out, err: '', code: 1 }, bad('fatal: bad config'), { ok: false, out: '', err: 'killed', code: 128 }]) {
    const a = fake({ [REWRITES]: reply })
    const res = await pushBranch(a.r, input)
    assert.equal(res.kind, 'refused')
    assert.ok(!a.calls.some((c) => c.startsWith('push') || c.startsWith('ls-remote') || c.startsWith('gh:')))
    const b = fake({ [REWRITES]: reply })
    const app = await pushApproved(b.r, approved)
    assert.equal(app.kind, 'refused')
    assert.ok(!b.calls.some((c) => c.startsWith('push')))
  }
  assert.match((await pushBranch(fake({ [REWRITES]: rules }).r, input)).text, /insteadOf/i)
})

test('the remote line is matched to the exact branch ref', async () => {
  const { r, calls } = fake({ [`ls-remote --heads ${URL}`]: ok(`${OTHER}\trefs/heads/feature/main\n${TIP}\trefs/heads/main\n`) })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'pushed')
  assert.ok(calls.includes(`rev-list --count ${TIP}..${SHA}`))
})

test('a remote with commits the local branch lacks is refused, never forced', async () => {
  const { r, calls } = fake({ [`merge-base --is-ancestor ${TIP} ${SHA}`]: bad('') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /never forced/)
  assert.ok(!calls.some((c) => c.startsWith('push')))
})

test('nothing to push is refused as such', async () => {
  const { r, calls } = fake({ [`rev-list --count ${TIP}..${SHA}`]: ok('0\n') })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /nothing to push/i)
  assert.ok(!calls.some((c) => c.startsWith('push')))
})

test('a new remote branch is ranged against the remote own tips that exist locally, not local tracking refs', async () => {
  const { r, calls } = fake({
    [`ls-remote --heads ${URL}`]: ok(`${OTHER}\trefs/heads/dev\n${MISSING}\trefs/heads/old\n`),
    [`cat-file -e ${OTHER}^{commit}`]: ok(),
    [`cat-file -e ${MISSING}^{commit}`]: bad('fatal: Not a valid object name'),
    [`rev-list --count ${SHA} --not ${OTHER}`]: ok('3\n'),
    [`${LOG} ${SHA} --not ${OTHER}`]: ok(`${SHA}\n\ndiff --git a/a.ts b/a.ts\n+x\n`)
  })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'pushed')
  assert.match(res.text, /\(3 commits\)/)
  assert.ok(!calls.some((c) => c.startsWith('merge-base')))
  assert.ok(!calls.some((c) => c.includes('--remotes')))
})

test('a remote with no branches scans every commit reachable from the sha', async () => {
  const { r } = fake({
    [`ls-remote --heads ${URL}`]: ok(''),
    [`rev-list --count ${SHA}`]: ok('5\n'),
    [`${LOG} ${SHA}`]: ok(`${SHA}\n\ndiff --git a/a.ts b/a.ts\n+x\n`)
  })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'pushed')
  assert.match(res.text, /\(5 commits\)/)
})

// The '@' comes from a constant, so the personal-details scan does not read these URLs as email addresses.
const AT = '@'

test('credentials are stripped from the remote URL in everything returned', async () => {
  const secretUrl = `https://user:ghp_secretvalue${AT}github.com/owner/repo.git`
  const { r } = fake({}, secretUrl)
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'pushed')
  assert.ok(!JSON.stringify(res).includes('ghp_secretvalue'))
  assert.ok(!JSON.stringify(res).includes('user:'))
  assert.match(res.text, /github\.com\/owner\/repo\.git/)
  assert.equal(cleanUrl(`https://tok${AT}github.com/o/r.git`), 'https://github.com/o/r.git')
  assert.equal(cleanUrl(`git${AT}github.com:o/r.git`), `git${AT}github.com:o/r.git`)
})

test('a failed push command is a refusal, with credentials kept out of the reason', async () => {
  const { r } = fake({ [PUSH(URL)]: bad(`fatal: unable to access https://user:tok123${AT}github.com/o/r.git: denied`) })
  const res = await pushBranch(r, input)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /denied/)
  assert.ok(!res.text.includes('tok123'))
})

const SYMREF = `ls-remote --symref ${URL} HEAD`
const work = (extra: Record<string, Reply> = {}): Record<string, Reply> => ({
  'check-ref-format --branch feat/x': ok('feat/x'),
  'rev-parse --verify refs/heads/feat/x': ok(SHA),
  [`ls-remote --heads ${URL}`]: ok(`${TIP}\trefs/heads/feat/x`),
  [PUSH(URL, 'feat/x')]: ok(),
  [SYMREF]: ok(`ref: refs/heads/trunk\tHEAD\n${OTHER}\tHEAD\n`),
  ...extra
})

test('away: a work branch on a private repo with a clean scan is pushed', async () => {
  const { r, calls } = fake(work())
  const res = await pushBranch(r, { ...input, branch: 'feat/x', away: true })
  assert.equal(res.kind, 'pushed')
  assert.ok(calls.includes(SYMREF))
})

test('away: main, master (any case) and the remote default branch need approval and push nothing', async () => {
  for (const branch of ['main', 'MAIN', 'master', 'Master', 'trunk']) {
    const { r, calls } = fake({
      [`check-ref-format --branch ${branch}`]: ok(branch),
      [`rev-parse --verify refs/heads/${branch}`]: ok(SHA),
      [`ls-remote --heads ${URL}`]: ok(`${TIP}\trefs/heads/${branch}`),
      [PUSH(URL, branch)]: ok(),
      [SYMREF]: ok(`ref: refs/heads/trunk\tHEAD\n${OTHER}\tHEAD\n`)
    })
    const res = await pushBranch(r, { ...input, branch, away: true })
    assert.equal(res.kind, 'needs-approval', branch)
    if (res.kind === 'needs-approval') assert.match(res.failed.join(' '), /default|main|master/i, branch)
    assert.ok(!calls.some((c) => c.startsWith('push')), branch)
  }
})

test('away: an unreadable default branch needs approval', async () => {
  for (const reply of [bad('network'), ok(''), ok(`${OTHER}\tHEAD\n`)]) {
    const { r, calls } = fake(work({ [SYMREF]: reply }))
    const res = await pushBranch(r, { ...input, branch: 'feat/x', away: true })
    assert.equal(res.kind, 'needs-approval')
    if (res.kind === 'needs-approval') assert.match(res.failed.join(' '), /default branch/i)
    assert.ok(!calls.some((c) => c.startsWith('push')))
  }
})

test('away: a public repo or a secret still needs approval on a work branch', async () => {
  const { r } = fake(work({ [`gh:repo view ${URL} --json visibility`]: ok('{"visibility":"PUBLIC"}') }))
  assert.equal((await pushBranch(r, { ...input, branch: 'feat/x', away: true })).kind, 'needs-approval')
})

test('not away (false or absent): no default-branch read, and main pushes as before', async () => {
  for (const away of [false, undefined]) {
    const { r, calls } = fake()
    const res = await pushBranch(r, { ...input, away })
    assert.equal(res.kind, 'pushed')
    assert.ok(!calls.some((c) => c.includes('--symref')))
  }
})

test('pushApproved pushes the approved sha when nothing moved', async () => {
  const { r, calls } = fake({ 'gh:repo view': bad('must not be asked') })
  const res = await pushApproved(r, approved)
  assert.equal(res.kind, 'pushed')
  assert.deepEqual(calls.filter((c) => c.startsWith('push')), [PUSH(URL)])
  assert.ok(!calls.some((c) => c.startsWith('gh:') || c.startsWith('log')), 'privacy and the scan are not asked again')
})

test('pushApproved pushes nothing when the branch moved, or is no longer a fast-forward', async () => {
  const moved = fake({ 'rev-parse --verify refs/heads/main': ok('c'.repeat(40)) })
  const a = await pushApproved(moved.r, approved)
  assert.equal(a.kind, 'refused')
  assert.match(a.text, /moved|changed/i)
  assert.ok(!moved.calls.some((c) => c.startsWith('push')))
  const diverged = fake({ [`merge-base --is-ancestor ${TIP} ${SHA}`]: bad('') })
  const b = await pushApproved(diverged.r, approved)
  assert.equal(b.kind, 'refused')
  assert.ok(!diverged.calls.some((c) => c.startsWith('push')))
})

test('pushApproved pushes nothing when the push URL changed since the approval', async () => {
  const { r, calls } = fake({}, 'https://github.com/owner/elsewhere.git')
  const res = await pushApproved(r, approved)
  assert.equal(res.kind, 'refused')
  assert.match(res.text, /changed/i)
  assert.ok(!calls.some((c) => c.startsWith('push')))
})
