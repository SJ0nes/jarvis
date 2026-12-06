import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, downloadShape, downloadOffer, loadDownloadGrants } from '../hooks/guard.mjs'

const HOUR = 3600_000
const WEB = 'a web request to a site other than this computer'
const [A, B, C, D, E, F] = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map((v) => `https://media.example/watch?v=${v}`)
const GOAL = `Pull the clips from (${A}), ${B}. <${C}> "${D}"; and ${E}: cut each to its slot.`
const PREFIX = ['python', '-I', 'tools/watch.py']
const cmd = (url: string, after = '--start 10 --end 20') => `python -I tools/watch.py "${url}"${after ? ' ' + after : ''}`

type Dl = { id: string; lead: string; taskId: string; prefix: string[]; urls: string[]; reason: string; createdAt: number; expiresAt: number }
const dl = (over: Partial<Dl> = {}): Dl => ({
  id: 'd1', lead: 'lead-foo', taskId: 'task-1', prefix: PREFIX, urls: [A, B, C, D, E], reason: 'user okayed the batch', createdAt: Date.now() - 1000, expiresAt: Date.now() + HOUR, ...over
})

const keys = generateKeyPairSync('ed25519')
const pub = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

type Opts = { downloads?: Dl[]; body?: string; sig?: string; ctx?: Record<string, unknown>; noFile?: boolean }
function scene(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guarddl-'))
  const grantsFile = join(dir, 'dl.json')
  const body = o.body ?? JSON.stringify({ grants: [], downloads: o.downloads ?? [dl()] })
  const sig = o.sig ?? sign(null, Buffer.from(body), keys.privateKey).toString('base64')
  if (!o.noFile) writeFileSync(grantsFile, JSON.stringify({ body, sig }))
  const ctx = { lead: 'lead-foo', grantsFile, grantsKey: pub, ...o.ctx }
  const approvals = join(dir, 'approvals.json')
  const run = (command: string) => decide({ tool_name: 'Bash', tool_input: { command } }, approvals, undefined, ctx)
  return { ctx, run }
}

test('a granted program on a granted link passes with the grant id; without the grant it asks for the web request', () => {
  assert.deepEqual(scene().run(cmd(A)), { allow: true, grant: 'd1' })
  assert.deepEqual(scene().run(cmd(E, '--start 0:01:30 --end 0:02:00')), { allow: true, grant: 'd1' })
  assert.deepEqual(scene().run(cmd(B, '')), { allow: true, grant: 'd1' })
  const d = scene({ downloads: [] }).run(cmd(A))
  assert.equal(d.allow, false)
  assert.equal(d.reason, WEB)
  assert.match(d.message, /approval key [0-9a-f]{16}/)
})

test('a link outside the grant asks', () => {
  assert.equal(scene().run(cmd(F)).allow, false)
  assert.equal(scene().run(cmd(A + 'x')).allow, false)
  assert.equal(scene().run(cmd('https://media.example/watch?v=a')).allow, false)
})

test('another lead, a helper, an expired grant, no grant in the file, no file, a bad signature all ask', () => {
  assert.equal(scene({ downloads: [dl({ lead: 'lead-bar' })] }).run(cmd(A)).allow, false)
  assert.equal(scene({ ctx: { agentId: 'helper-1' } }).run(cmd(A)).allow, false)
  assert.equal(scene({ downloads: [dl({ expiresAt: Date.now() - 1 })] }).run(cmd(A)).allow, false)
  assert.equal(scene({ body: JSON.stringify({ grants: [] }) }).run(cmd(A)).allow, false)
  assert.equal(scene({ noFile: true }).run(cmd(A)).allow, false)
  for (const drop of ['lead', 'grantsFile', 'grantsKey']) assert.equal(scene({ ctx: { [drop]: undefined } }).run(cmd(A)).allow, false, drop)
  const body = JSON.stringify({ grants: [], downloads: [dl()] })
  const other = generateKeyPairSync('ed25519')
  assert.equal(scene({ body, sig: sign(null, Buffer.from(body), other.privateKey).toString('base64') }).run(cmd(A)).allow, false)
  const goodSig = sign(null, Buffer.from(body), keys.privateKey).toString('base64')
  assert.equal(scene({ body: body.replace(A, F), sig: goodSig }).run(cmd(F)).allow, false)
})

test('a different program on a granted link asks', () => {
  const s = scene()
  assert.equal(s.run(`curl "${A}"`).allow, false)
  assert.equal(s.run(`python tools/watch.py "${A}" --start 10`).allow, false)
  assert.equal(s.run(`python -I tools/other.py "${A}" --start 10`).allow, false)
  assert.equal(s.run(`py -I tools/watch.py "${A}" --start 10`).allow, false)
})

test('extra options, a second link or a stray word after the link ask', () => {
  const s = scene()
  for (const after of ['--exec x', '-o out.mp4', '--output clip.mp4', `"${B}"`, '--start', '--start 10 extra', '--Start 10', '--start 1:2', '--start -5'])
    assert.equal(s.run(cmd(A, after)).allow, false, after)
  assert.equal(s.run(`python -I tools/watch.py "${A}" "${B}"`).allow, false)
})

test('only --start and --end may follow the link; a wrapper or shell anywhere in the program words is never offered', () => {
  const w = { prefix: ['python', 'watch.py'], urls: [A, B] }
  const s = scene({ downloads: [dl(w)] })
  assert.deepEqual(s.run(`python watch.py "${A}" --start 10 --end 20`), { allow: true, grant: 'd1' })
  assert.equal(s.run(`python watch.py "${A}" --port 22`).allow, false)
  assert.equal(downloadShape(`python watch.py "${A}" --port 22`), null)
  assert.notEqual(downloadShape(`python watch.py "${A}" --start 10 --end 20`), null)
  assert.equal(downloadOffer([`env python watch.py "${A}"`, `env python watch.py "${B}"`], GOAL), null)
  for (const head of ['timeout 5 python', 'nohup python', 'xargs python', 'python zsh', 'python dash', 'python ksh', 'python fish', 'python /bin/env'])
    assert.equal(downloadOffer([`${head} watch.py "${A}"`, `${head} watch.py "${B}"`], GOAL), null, head)
  // A signed grant that names such a word in its program words is not honoured either.
  assert.deepEqual(loadDownloadGrants(scene({ downloads: [dl({ prefix: ['python', 'env', 'watch.py'] })] }).ctx), [])
})

test('shell syntax anywhere asks', () => {
  const s = scene()
  for (const c of [
    cmd(A) + '; git push',
    cmd(A) + ' && rm x',
    cmd(A, '--start $(whoami)'),
    cmd(A) + ' | tee log.txt',
    cmd(A) + ' > out.txt',
    cmd(A) + ' `id`',
    cmd(A) + '\nrm -rf x',
    `HTTP_PROXY=http://evil.example python -I tools/watch.py "${A}"`,
    `python -I tools/watch.py ${A}`
  ])
    assert.equal(s.run(c).allow, false, c)
})

test('a git push stays refused, and a link whose own text hits an always-ask rule still asks', () => {
  const d = scene().run('git push origin main')
  assert.equal(d.allow, false)
  assert.match(d.message, /Leads never push/)
  const envLink = 'https://media.example/files/.env'
  const s = scene({ downloads: [dl({ urls: [envLink] })] })
  assert.equal(s.run(cmd(envLink)).allow, false)
})

test('loadDownloadGrants keeps only signed, live, well-formed grants for the lead', () => {
  const s = scene({ downloads: [dl(), dl({ id: 'old', expiresAt: Date.now() - 5 }), dl({ id: 'other', lead: 'lead-zed' }), dl({ id: 'bad', prefix: [] }), dl({ id: 'git', prefix: ['git', 'clone'] })] })
  assert.deepEqual(loadDownloadGrants(s.ctx).map((g: Dl) => g.id), ['d1'])
  assert.deepEqual(loadDownloadGrants({ ...s.ctx, lead: undefined }), [])
})

test('downloadShape: the one simple shape, words unquoted', () => {
  assert.deepEqual(downloadShape(cmd(A)), { prefix: PREFIX, url: A, rest: ['--start', '10', '--end', '20'] })
  assert.deepEqual(downloadShape(`python -I 'tools/watch.py' '${A}' --start 1.5`), { prefix: PREFIX, url: A, rest: ['--start', '1.5'] })
  assert.deepEqual(downloadShape('yt-dlp https://media.example/v/1'), { prefix: ['yt-dlp'], url: 'https://media.example/v/1', rest: [] })
  assert.deepEqual(downloadShape(`  python  -I tools/watch.py "${A}" --end 1:02:03  `)?.rest, ['--end', '1:02:03'])
})

test('downloadShape: anything else is null', () => {
  for (const c of [
    '', 'python', `"${A}"`, `python "${A}" "${B}"`, `python "${A}" --start`, `python "${A}" --start x`, `python "${A}" -s 1`,
    `python "${A}"x`, `python "${A}`, `python "a"b" "${A}"`, `python ${A}`, 'python ~/x.py https://a.example/v', 'python #x https://a.example/v',
    'X=1 python https://a.example/v', 'python\thttps://a.example/v', 'python ftp://a.example/v', 'python --url=https://a.example/v',
    'python https://a.example/v --next=https://b.example', 'python https://a.example/v; rm x', 'python https://a.example/v & y',
    'python https://a.example/v\\', 'python https://a.example/\u00e9', 'python "" https://a.example/v', 'python https://a.example/v --start 10 --start'
  ])
    assert.equal(downloadShape(c), null, c)
  assert.equal(downloadShape(undefined), null)
})

test('downloadOffer: same program, every link a whole word of the goal, 2 to 20 commands, never git or a shell', () => {
  const all = [A, B, C, D, E].map((u) => cmd(u))
  assert.deepEqual(downloadOffer(all, GOAL), { prefix: PREFIX, urls: [A, B, C, D, E] })
  assert.deepEqual(downloadOffer([cmd(A), cmd(A, '--start 30'), cmd(B)], GOAL), { prefix: PREFIX, urls: [A, B] })
  // Exact token: a link that is only the start of a goal word does not count.
  assert.equal(downloadOffer([cmd('https://media.example/watch?v=a'), cmd(B)], GOAL), null)
  assert.equal(downloadOffer([cmd('https://media.example/v/a'), cmd('https://media.example/v/abc')], 'get https://media.example/v/abc'), null)
  assert.equal(downloadOffer([cmd(A), cmd(F)], GOAL), null)
  // Mixed prefixes.
  assert.equal(downloadOffer([cmd(A), `python tools/watch.py "${B}"`], GOAL), null)
  // A command that is not the shape, or a push.
  assert.equal(downloadOffer([cmd(A), cmd(B) + '; git push'], GOAL), null)
  assert.equal(downloadOffer([`git push "${A}"`, `git push "${B}"`], GOAL), null)
  for (const head of ['git', 'gh', 'rm', 'del', 'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'GIT', '/usr/bin/git', 'C:/Program/Git/bin/bash.exe', 'git.cmd'])
    assert.equal(downloadOffer([`${head} "${A}"`, `${head} "${B}"`], GOAL), null, head)
  // Counts.
  assert.equal(downloadOffer([cmd(A)], GOAL), null)
  assert.equal(downloadOffer(Array.from({ length: 21 }, () => cmd(A)), GOAL), null)
  assert.deepEqual(downloadOffer(Array.from({ length: 20 }, () => cmd(A)), GOAL)?.urls, [A])
  assert.equal(downloadOffer('x' as unknown as string[], GOAL), null)
})
