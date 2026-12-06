import { test } from 'node:test'
import assert from 'node:assert/strict'

// @ts-expect-error plain JavaScript hook script without types
import { needsUser } from '../hooks/guard.mjs'

const allowed = (c: string, tool = 'Bash') => assert.equal(needsUser(tool, { command: c }), null, c)
const asked = (c: string, tool = 'Bash') => assert.notEqual(needsUser(tool, { command: c }), null, c)
const ENV = /\.env or secrets/
const askedEnv = (c: string) => assert.match(String(needsUser('Bash', { command: c })), ENV, c)

test('B6: listing or testing for a .env or secrets path cannot read it', () => {
  for (const c of [
    'ls .env',
    'ls -a .env*',
    'ls -la .env.local secrets/',
    'ls ".env"',
    'dir .env',
    'Get-ChildItem .env',
    'gci -Force .env*',
    'test -f .env',
    'test -e secrets/key.txt',
    '[ -f .env ] && echo yes',
    '[ -d secrets/ ]',
    'Test-Path .env',
    'Test-Path -Path secrets/a.txt',
    'ls .env* 2>/dev/null; git status',
    'git status -sb && ls -a . scripts && cat package.json && ls .env* 2>/dev/null; git -C /c/work/other status -sb | head -20'
  ])
    allowed(c)
})

test('B6: a git exclude pathspec names .env without reading it', () => {
  for (const c of [
    "git archive c2a4258 -- . ':(exclude,glob)**/.env*'",
    "git ls-files -- . ':!.env'",
    'git diff --stat -- . ":^secrets/"',
    "git status -- . ':(exclude).env'"
  ])
    allowed(c)
})

test('B6: the message and format text of git log and git commit is only text', () => {
  for (const c of [
    'git log --grep=".env" --oneline',
    'git log --grep ".env" --oneline',
    'git log --format="%h .env" -5',
    'git log --pretty=format:".env %s" -5',
    'git log --author=".env" -5',
    'git commit -m "stop committing .env"',
    'git commit --message="ignore .env files"',
    'git commit -m "x" --author=".env <a@b.c>"'
  ])
    allowed(c)
})

test('B6: reading or changing a .env or secrets file stays refused, whatever the command', () => {
  for (const c of [
    'cat .env',
    'type .env',
    'Get-Content .env',
    'head .env',
    'tail -n 5 .env',
    'less .env',
    'more .env',
    'grep KEY .env',
    'rg KEY .env',
    "sed -n 1p .env",
    "awk '{print}' .env",
    'cp .env /tmp/x',
    'mv .env x',
    'source .env',
    '. .env',
    'grep -r X .env*',
    'git log -p -- .env',
    'git show HEAD:.env',
    'git diff -- .env',
    'git grep X -- .env',
    'git blame .env',
    'git cat-file -p HEAD:.env',
    'ls .env && cat .env',
    'ls .env | xargs cat',
    'ls $(cat .env)',
    'python -c "open(\'.env\')"',
    'node -e "require(\'fs\').readFileSync(\'.env\')"',
    '< .env cmd',
    'cat < .env',
    'git commit -m "x" -- .env',
    'git log --grep=x -p -- .env',
    'git commit -m x -F .env',
    'cat secrets/key.txt',
    'head secrets/key.txt',
    'grep X secrets/key.txt',
    'git show HEAD:secrets/key.txt',
    'git log -p -- secrets/key.txt',
    'ls secrets/ && cat secrets/key.txt',
    'cat ":!x" .env',
    "sh -c ':!x; cat .env'",
    'grep -rnE "5173|PORT|VITE_" apps/server/src .env*'
  ])
    askedEnv(c)
})

test('B6: a lister or test next to a later read through $ stays refused', () => {
  for (const c of ['ls .env; cat $_', 'test -e .env && cat "$_"', 'ls ${F:=.env}; cat $F', '[ -f .env ] && cat $_']) askedEnv(c)
})

test('B6: --pretty and --format take a value only as --opt=value, so a spaced .env is a path', () => {
  for (const c of ['git log -p --pretty .env', 'git log --format .env']) askedEnv(c)
})

test('B6: plain listings, tests and message text stay allowed', () => {
  for (const c of ['ls .env', 'test -f .env', "git log --format='%s .env'", 'git log --pretty=format:x', 'git commit -m "mention .env"', "git diff -- . ':!.env'"])
    allowed(c)
})

test('B6: a listing whose output can reach another command or a file still asks', () => {
  for (const c of [
    'cat $(ls .env*)',
    'cat `ls .env`',
    'xargs cat < <(ls .env)',
    'ls .env | xargs cat',
    'ls .env* | while read f; do cat "$f"; done',
    'ls .env > list.txt',
    'ls .env >> list.txt',
    'ls .env | tee list.txt',
    'ls .env &> list.txt',
    'test -f .env > out',
    'git log --grep=.env $(cat .env)',
    'git archive HEAD \':!.env\' $(cat .env)'
  ])
    asked(c)
})

test('B6: a plain listing or test with only an error redirect stays allowed', () => {
  for (const c of ['ls -a .env', 'test -f .env && echo yes', 'ls .env* 2>/dev/null; git status']) allowed(c)
})

test('B6: file tools on a .env or secrets path are still refused', () => {
  for (const tool of ['Read', 'Edit', 'Write'])
    for (const p of ['.env', 'app/.env.local', 'app/secrets/key.txt']) assert.notEqual(needsUser(tool, { file_path: p }), null, `${tool} ${p}`)
})

test('B6: a variable assignment ahead keeps the whole command read as is (still asks)', () => {
  asked("S=/c/work/tmp/baseline; mkdir -p $S; git archive c2a4258 -- . ':(exclude,glob)**/.env*' | tar -x -C $S")
})

test('B6: git grep for key names in src is recorded as it is today (allowed)', () => {
  allowed('git grep -nE "[A-Z0-9_]*(TOKEN|_KEY|SECRET)" HEAD -- src')
})
