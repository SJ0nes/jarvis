import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contentRule, describeFinding, pathRule, scanLog } from '../src/main/secretScan.ts'

// Fake keys are built from pieces so this file does not trip the commit guard itself.
const anthropic = ['sk-', 'ant-', 'a'.repeat(24)].join('')
const github = ['gh', 'p_', 'b'.repeat(36)].join('')
const aws = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('')
const pem = ['-----BEGIN ', 'RSA PRIVATE ', 'KEY-----'].join('')
const sha = 'abcdef0123456789abcdef0123456789abcdef01'

test('path rules: credential-looking names, but .env.example is fine', () => {
  assert.match(pathRule('config/service-account-prod.json') ?? '', /service account key/)
  assert.match(pathRule('.env') ?? '', /dotenv/)
  assert.match(pathRule('app/.env.local') ?? '', /dotenv/)
  assert.equal(pathRule('.env.example'), null)
  assert.match(pathRule('certs/site.pem') ?? '', /private key/)
  assert.match(pathRule('my-token.txt') ?? '', /token file/)
  assert.match(pathRule('api_key.json') ?? '', /api key file/)
  assert.match(pathRule('passwords.txt') ?? '', /passphrase or password file/)
  assert.equal(pathRule('src/main/push.ts'), null)
})

test('content rules: each known shape is found and plain code is not', () => {
  assert.match(contentRule(`key = "${anthropic}"`) ?? '', /Anthropic/)
  assert.match(contentRule(`token ${github}`) ?? '', /GitHub/)
  assert.match(contentRule(aws) ?? '', /AWS/)
  assert.match(contentRule(pem) ?? '', /PEM/)
  assert.match(contentRule('JARVIS_HOOK_TOKEN=' + 'x'.repeat(24)) ?? '', /server-only/)
  assert.match(contentRule(`const a = { JARVIS_STATUS_TOKEN: "${'y'.repeat(24)}" }`) ?? '', /server-only/)
  assert.equal(contentRule('const t = process.env.JARVIS_HOOK_TOKEN'), null)
  assert.equal(contentRule('JARVIS_HOOK_TOKEN='), null)
  assert.equal(contentRule('const answer = 42'), null)
})

test('a service-role JWT is found, an anon one is not', () => {
  const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url')
  const jwt = (role: string): string => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role, iss: 'supabase' })}.${'s'.repeat(20)}`
  assert.match(contentRule(`k=${jwt('service_role')}`) ?? '', /service-role/)
  assert.equal(contentRule(`k=${jwt('anon')}`), null)
})

test('scanLog reads added lines and file names per commit, and never returns the value', () => {
  const log = [
    sha,
    '',
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1,2 @@',
    ` const ok = 1`,
    `+const k = "${anthropic}"`,
    '',
    sha.replace('abcdef0', '1234567'),
    '',
    'diff --git a/.env b/.env',
    'new file mode 100644',
    '+++ b/.env',
    '+PLAIN=1'
  ].join('\n')
  const f = scanLog(log)
  assert.deepEqual(f.map((x) => [x.pattern, x.file, x.commit]), [
    ['content matches Anthropic API key', 'src/a.ts', 'abcdef0'],
    ['path looks like a dotenv', '.env', '1234567']
  ])
  assert.ok(!JSON.stringify(f).includes(anthropic))
  assert.ok(!f.map(describeFinding).join('\n').includes(anthropic))
})

test('scanLog: a removed line or a context line is not a finding, but a secret added then removed is', () => {
  const only = [sha, '', 'diff --git a/a b/a', '--- a/a', '+++ b/a', `-old ${anthropic}`, ` ctx ${anthropic}`].join('\n')
  assert.deepEqual(scanLog(only), [])
  const two = [sha, '', 'diff --git a/a b/a', `+v ${anthropic}`, '', sha.replace('abcdef0', '7654321'), '', 'diff --git a/a b/a', `-v ${anthropic}`].join('\n')
  assert.equal(scanLog(two).length, 1)
})
