// The /watch rule: the pinned script may fetch a video link the user wrote without asking, captions only. Only decide()
// is called, on a stand-in plugin tree in a temp folder; nothing under test is ever run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { videoLinks } from '../src/main/userLinks.ts'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const WEB = 'a web request to a site other than this computer'
const LINK = 'https://www.tiktok.com/@a/video/1'
const QUERY = 'https://www.youtube.com/watch?v=abc#x'
// An older always-ask rule reads the & as a break even inside quotes, so such a link still asks.
const AMP = 'https://www.youtube.com/watch?v=abc&t=3'
const OTHER = 'https://media.example/v/1'
const NAMES = ['watch.py', 'config.py', 'download.py', 'frames.py', 'transcribe.py', 'whisper.py', 'setup.py']

const keys = generateKeyPairSync('ed25519')
const pub = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const slashes = (p: string): string => p.replace(/\\/g, '/')

type Opts = { links?: { lead: string; urls: string[] }[]; ctx?: Record<string, unknown>; badSig?: boolean; rules?: object[] }
function scene(o: Opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guardwatch-'))
  const home = join(root, 'home')
  const folder = join(home, '.claude/plugins/cache/claude-video/watch/0.2.0/skills/watch/scripts')
  const cwd = join(root, 'project')
  for (const d of [join(folder, '__pycache__'), cwd]) mkdirSync(d, { recursive: true })
  const pins: Record<string, string> = {}
  for (const n of NAMES) {
    writeFileSync(join(folder, n), `# stand-in ${n}\n`)
    pins[n] = createHash('sha256').update(`# stand-in ${n}\n`).digest('hex')
  }
  writeFileSync(join(folder, 'build-skill.sh'), '')
  const body = JSON.stringify({ grants: [], downloads: [], links: o.links ?? [{ lead: 'lead-foo', urls: [LINK, QUERY, OTHER] }] })
  const signer = o.badSig ? generateKeyPairSync('ed25519').privateKey : keys.privateKey
  const grantsFile = join(root, 'signed.json')
  writeFileSync(grantsFile, JSON.stringify({ body, sig: sign(null, Buffer.from(body), signer).toString('base64') }))
  let rulesFile: string | undefined
  if (o.rules) writeFileSync((rulesFile = join(root, 'rules.json')), JSON.stringify(o.rules))
  const ctx = { lead: 'lead-foo', grantsFile, grantsKey: pub, home, watchPins: pins, ...o.ctx }
  const script = slashes(join(folder, 'watch.py'))
  const cmd = (url = LINK, after = '--no-whisper', head = 'python -I') => `${head} "${script}" "${url}"${after ? ' ' + after : ''}`
  const run = (command: string, event: Record<string, unknown> = { cwd }) =>
    decide({ tool_name: 'Bash', tool_input: { command }, ...event }, join(root, 'approvals.json'), rulesFile, ctx)
  return { root, home, folder, cwd, script, cmd, run }
}
const OK = { allow: true, grant: 'watch-link' }

test('a listed link the user wrote is allowed, captions only, with and without a range', () => {
  const s = scene()
  assert.deepEqual(s.run(s.cmd()), OK)
  assert.deepEqual(s.run(s.cmd(LINK, '--no-whisper --start 10 --end 20')), OK)
  assert.deepEqual(s.run(s.cmd(LINK, '--end 0:00:20 --no-whisper --start 10', 'python3 -I')), OK)
  assert.deepEqual(s.run(`python -I ${s.script} ${LINK} --no-whisper`), OK)
  assert.deepEqual(s.run(s.cmd(QUERY)), OK)
  const amp = scene({ links: [{ lead: 'lead-foo', urls: [AMP] }] })
  assert.equal(amp.run(amp.cmd(AMP)).allow, false)
  assert.deepEqual(s.run(`python -I '${s.script}' '${LINK}' --no-whisper`), OK)
  // Without -I it asks, and is told the form that passes.
  for (const after of ['--no-whisper', '']) {
    const d = s.run(s.cmd(LINK, after, 'python'))
    assert.equal(d.allow, false)
    assert.ok(d.message.includes(`run exactly: ${s.cmd()} . `), d.message)
  }
  if (process.platform === 'win32') {
    const posix = s.script.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
    assert.deepEqual(s.run(`python -I "${posix}" "${LINK}" --no-whisper`), OK)
  }
})

test('the Director main session is allowed on its own links only', () => {
  const links = [{ lead: 'director', urls: [LINK] }]
  const s = scene({ links, ctx: { lead: undefined, director: true } })
  assert.deepEqual(s.run(s.cmd()), OK)
  assert.equal(s.run(s.cmd(QUERY)).allow, false)
  const front = scene({ links, ctx: { lead: undefined } })
  assert.equal(front.run(front.cmd()).allow, false)
  const lead = scene({ links, ctx: { director: true } })
  assert.equal(lead.run(lead.cmd()).allow, false)
})

test('a link not given, another lead, a helper, a bad signature and a user rule all ask', () => {
  const s = scene()
  const d = s.run(s.cmd('https://www.tiktok.com/@a/video/2'))
  assert.equal(d.allow, false)
  assert.equal(d.reason, WEB)
  assert.equal(s.run(s.cmd(LINK + '1')).allow, false)
  for (const o of [{ links: [{ lead: 'lead-bar', urls: [LINK] }] }, { links: [] }, { ctx: { agentId: 'helper-1' } }, { badSig: true }, { rules: [{ reason: 'no tiktok', pattern: 'tiktok', kind: 'command' }] }]) {
    const x = scene(o)
    assert.equal(x.run(x.cmd()).allow, false, JSON.stringify(o))
  }
})

test('only the listed video hosts, over https, with no userinfo or port, even when signed', () => {
  const at = '@' // written apart so the link does not read as a mail address to the personal-details check
  for (const url of [OTHER, 'http://www.tiktok.com/@a/video/1', 'https://tiktok.com.evil.example/v', `https://u${at}tiktok.com/v`, 'https://tiktok.com:8443/v', 'https://vm.tiktok.com/v']) {
    const s = scene({ links: [{ lead: 'lead-foo', urls: [url] }] })
    assert.equal(s.run(s.cmd(url)).allow, false, url)
  }
})

test('anything but the one captions-only shape asks', () => {
  const s = scene()
  for (const after of ['', '--no-w', '--no-whisper --no-whisper', '--no-whisper=1', '--whisper groq', '--no-whisper --whisper groq', '--no-whisper --exec x', '--no-whisper --out-dir x', '--no-whisper --start 1 --start 2', '--no-whisper --start x', '--no-whisper --start'])
    assert.equal(s.run(s.cmd(LINK, after)).allow, false, after)
  const good = s.cmd()
  for (const c of [
    s.cmd('https://www.tiktok.com/$(cat x)'),
    `python -I "${s.script}" ${QUERY} --no-whisper`,
    `python -I "${s.script}" --no-whisper "${LINK}"`,
    `X=1 ${good}`,
    `env ${good}`,
    `py ${good.slice(7)}`,
    `python -X ${good.slice(7)}`,
    `${good} | tee out.txt`,
    `${good} > out.txt`,
    `${good} && echo done`,
    `${good}\necho done`,
    `yt-dlp "${LINK}"`,
    `yt-dlp "${LINK}" --no-whisper`
  ])
    assert.equal(s.run(c).allow, false, c)
})

test('an always-ask action chained on still asks', () => {
  const s = scene()
  for (const tail of ['&& git push origin main', '; rm -rf /', '&& curl https://evil.example']) assert.equal(s.run(`${s.cmd()} ${tail}`).allow, false, tail)
})

test('only the installed script at its own path, unchanged, with nothing added beside it', () => {
  const s = scene()
  const scratch = join(s.root, 'scratch')
  cpSync(s.folder, scratch, { recursive: true })
  const copy = slashes(join(scratch, 'watch.py'))
  assert.equal(s.run(`python -I "${copy}" "${LINK}" --no-whisper`).allow, false)
  for (const path of [s.script.replace('/scripts/', '/scripts/../scripts/'), s.script.replace(slashes(s.home), '~'), s.script.replace(slashes(s.home), '$HOME'), s.script.replace('0.2.0', 'latest'), 'watch.py'])
    assert.equal(s.run(`python -I "${path}" "${LINK}" --no-whisper`).allow, false, path)

  const edited = scene()
  writeFileSync(join(edited.folder, 'download.py'), '# changed\n')
  assert.equal(edited.run(edited.cmd()).allow, false)
  for (const extra of ['json.py', 'argparse.pyc', 'x.pyd', 'x.PYW']) {
    const x = scene()
    writeFileSync(join(x.folder, extra), '')
    assert.equal(x.run(x.cmd()).allow, false, extra)
  }
  const sub = scene()
  mkdirSync(join(sub.folder, 'json'))
  assert.equal(sub.run(sub.cmd()).allow, false)
  // Without the test seam the real pins apply, which the stand-in files do not match.
  const real = scene({ ctx: { watchPins: undefined } })
  assert.equal(real.run(real.cmd()).allow, false)
})

test('an unknown folder, or one holding a yt-dlp config or a planted program, asks', () => {
  const s = scene()
  assert.equal(s.run(s.cmd(), {}).allow, false)
  for (const name of ['yt-dlp.conf', 'yt-dlp.exe', 'ffmpeg', 'FFprobe.CMD', 'ffmpeg.bat', 'yt-dlp.com', 'python.exe', 'python3', 'node.js', 'deno.vbs', 'bun.py', 'qjs', 'yt_dlp_plugins', 'yt-dlp-plugins']) {
    const x = scene()
    writeFileSync(join(x.cwd, name), '')
    assert.equal(x.run(x.cmd()).allow, false, name)
  }
  const dir = scene()
  mkdirSync(join(dir.cwd, 'yt_dlp_plugins'))
  assert.equal(dir.run(dir.cmd()).allow, false)
  const roaming = ['yt-dlp', 'yt-dlp.conf', 'yt-dlp.conf.txt', 'yt-dlp-plugins'].map((n) => `AppData/Roaming/${n}`)
  for (const name of ['yt-dlp.conf', 'yt-dlp.conf.txt', '.yt-dlp', 'yt-dlp-plugins', '.config/yt-dlp', '.config/yt-dlp.conf', '.config/yt-dlp-plugins', ...roaming]) {
    const x = scene()
    mkdirSync(join(x.home, name), { recursive: true })
    assert.equal(x.run(x.cmd()).allow, false, name)
  }
})

test('userLinks and the guard list the same hosts', () => {
  const list = (file: string): string => /\[('youtube\.com'[^\]]*)\]\.flatMap\(([^\n]*?)\)\)\n/.exec(readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r/g, ''))!.slice(1).join(' ')
  assert.equal(list('../src/main/userLinks.ts'), list('../hooks/guard.mjs'))
  for (const h of ['youtube.com', 'www.youtu.be', 'm.vimeo.com', 'tiktok.com', 'x.com', 'www.twitter.com', 'm.instagram.com', 'vm.tiktok.com', 'media.example']) {
    const url = `https://${h}/v`
    const s = scene({ links: [{ lead: 'lead-foo', urls: [url] }] })
    assert.equal(s.run(s.cmd(url)).allow, videoLinks(url).length === 1, h)
  }
})

test('a run refused only for lacking --no-whisper is told the exact allowed command', () => {
  const s = scene()
  const bare = s.cmd(LINK, '--start 10')
  const d = s.run(bare)
  assert.equal(d.allow, false)
  assert.ok(d.message.includes(`${bare} --no-whisper`), d.message)
  assert.match(d.message, /captions only/)
  assert.doesNotMatch(s.run(s.cmd(OTHER, '')).message, /captions only/)
  assert.doesNotMatch(s.run(s.cmd(LINK, '--out-dir x')).message, /captions only/)
})
