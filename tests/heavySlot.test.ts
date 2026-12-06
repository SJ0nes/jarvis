// The test queue (hooks/slot.mjs): what counts as a heavy run, the hook that sends a lead to the wrapper, and the
// wrapper that waits for one of N slots. Pipe names are unique to this run, so it never meets a real lead's queue.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// @ts-expect-error plain JavaScript hook script without types
import { isHeavy } from '../hooks/slot.mjs'
// @ts-expect-error plain JavaScript hook script without types
import { needsUser } from '../hooks/guard.mjs'

const slot = fileURLToPath(new URL('../hooks/slot.mjs', import.meta.url)).replace(/\\/g, '/')
const wrap = `node "${slot}"`

/** This process's environment without anything the queue or a surrounding test runner put there. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of ['JARVIS_SLOT_HELD', 'JARVIS_HEAVY_RUNS', 'JARVIS_HEAVY_HOLD', 'JARVIS_SLOT_PIPE','JARVIS_RULES', 'NODE_TEST_CONTEXT']) delete env[k]
  return { ...env, ...extra }
}

test('heavy runs are recognised', () => {
  for (const c of [
    'npm test', 'npm t', 'npm run check', 'pnpm build', 'yarn e2e', 'yarn run test:unit', 'npm run build:web', 'npm.cmd test',
    'npm run --silent check', 'npm test -- --watch=false', 'npm test -- "tests/*.test.ts"',
    'vitest', 'npx vitest run', 'jest --ci', 'npx --yes jest', 'pytest', 'pytest -q tests', 'python -m pytest', 'uv run pytest',
    'uv run python -m pytest -x', 'playwright test', 'npx playwright test', 'cargo test', 'cargo build --release',
    'go test ./...', 'electron-vite build', 'npx electron-vite build',
    'node --test', 'node --test tests/*.test.ts', 'node --test --test-force-exit "tests/*.test.ts"', 'node --test tests/',
    'cd app && npm test', 'cd "C:/a b/app" && CI=1 npm test', 'CI=1 FORCE="x y" npm test', 'git status; npm test',
    'false || npm test', 'echo hi | npm test', 'git status\nnpm test', 'npm test 2>&1 | tail -20', 'npm test > out.log',
    `${wrap} npm test && npm run build`,
    // A script with its own test glob still runs everything when a file is added.
    'npm test -- tests/a.test.ts', 'pnpm test -- src/a.spec.tsx'
  ]) assert.equal(isHeavy(c), true, c)
})

test('targeted runs, light commands and mere words are not heavy', () => {
  for (const c of [
    'node --test tests/a.test.ts', 'node --test --test-force-exit tests/a.test.ts tests/b.test.ts', 'vitest a.test.ts',
    'npx vitest run src/a.spec.tsx', 'jest src/a.test.js', 'pytest tests/test_a.py', 'pytest tests/test_a.py::test_one',
    'python -m pytest tests/test_a.py', 'playwright test e2e/a.spec.ts', 'tsc --noEmit', 'npm run typecheck', 'npm run lint',
    'npx oxlint', 'npm run dev', 'node scripts/x.mjs --test', 'node -e "1" --test', 'git commit -m "npm test"',
    "git commit -m 'run && npm test'", 'echo "a; npm test"', 'grep -r "npm test" . # npm test', 'ls # ; npm test',
    "git commit -F - <<'EOF'\nnpm test\nEOF", 'cat > n.txt <<-END\n\tnpm run check\n\tEND\ngit status',
    "git commit -m @'\nnpm test\n'@", 'git commit -m "$(cat <<\'EOF\'\nsay "x"\nnpm test\nEOF\n)"',
    `${wrap} npm test`, `CI=1 ${wrap} npx vitest`, `cd app && ${wrap} npm run check`, ''
  ]) assert.equal(isHeavy(c), false, c)
})

test('a bare dependency install is heavy, one that names a package is not', () => {
  for (const c of [
    'npm ci', 'npm ci --ignore-scripts', 'npm install', 'npm i', 'npm install --no-audit --no-fund', 'npm i --legacy-peer-deps', 'npm.cmd ci',
    'pnpm install', 'pnpm i', 'pnpm install --frozen-lockfile', 'yarn install', 'yarn', 'yarn install --frozen-lockfile', 'yarn --frozen-lockfile',
    'uv sync', 'uv sync --frozen', 'npx uv sync', 'cd app && npm ci'
  ]) assert.equal(isHeavy(c), true, c)
  for (const c of [
    'npm install left-pad', 'npm i -D x', 'npm install --save-dev x', 'npm install -- x', 'npm ci left-pad', 'pnpm add x', 'pnpm i x', 'pnpm install x',
    'yarn add x', 'yarn i', 'uv add x', 'uv sync x', 'uv pip install x', `${wrap} npm ci`
  ]) assert.equal(isHeavy(c), false, c)
})

function hook(input: string, env: Record<string, string> = { JARVIS_HEAVY_RUNS: '2' }) {
  return spawnSync(process.execPath, [slot, '--hook'], { input, env: cleanEnv(env), encoding: 'utf8' })
}
const event = (command: string, tool = 'Bash') => JSON.stringify({ tool_name: tool, tool_input: { command } })

test('the hook sends an unwrapped heavy run to the queue, and says it is not a guard refusal', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    const r = hook(event('cd app && npm test', tool))
    assert.equal(r.status, 0)
    const out = JSON.parse(r.stdout).hookSpecificOutput
    assert.equal(out.hookEventName, 'PreToolUse')
    assert.equal(out.permissionDecision, 'deny')
    for (const part of [wrap, 'NOT a guard refusal', 'needs no approval', 'test queue', '600000', 'run_in_background']) assert.ok(out.permissionDecisionReason.includes(part), part)
  }
})

test('the hook sends npm ci to the wrapper, and the wrapper refuses npm install somepkg', () => {
  assert.ok(hook(event('npm ci')).stdout.includes('deny'))
  assert.equal(hook(event('npm install somepkg')).stdout, '')
  const r = spawnSync(process.execPath, [slot, 'npm', 'install', 'somepkg'], { env: cleanEnv(), encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.ok(r.stderr.trim())
})

test('the hook says nothing about anything else, or when it cannot tell', () => {
  for (const r of [
    hook(event('git status')), hook(event(`${wrap} npm test`)), hook(event('npm test', 'Read')), hook('not json'), hook(''),
    hook(event('npm test'), {}), hook(event('npm test'), { JARVIS_HEAVY_RUNS: '0' }), hook(JSON.stringify({ tool_name: 'Bash' }))
  ]) {
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
    assert.equal(r.stderr, '')
  }
})

test('the hook leaves alone what the guard would ask the user about, so an approval is not spent on a queued call', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-slot-rules-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rules = join(dir, 'rules.json')
  writeFileSync(rules, JSON.stringify([{ kind: 'command', reason: 'the live shop', pattern: '^npm run build:live' }]))
  const broken = join(dir, 'broken.json')
  writeFileSync(broken, 'not json')
  const env = { JARVIS_HEAVY_RUNS: '2', JARVIS_RULES: rules }
  for (const r of [
    hook(event('npm test && git push')), hook(event('npm test && git push', 'PowerShell')), hook(event('npm run build:live'), env),
    hook(event('npm test'), { ...env, JARVIS_RULES: broken })
  ]) {
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
  assert.ok(hook(event('npm test'), env).stdout.includes('deny'))
})

test('the hook leaves alone a heavy run the wrapper would refuse for its arguments', () => {
  for (const c of ['npm test -- -t "100%"', "npm test -- -t 'a \"b\"'", 'npm test -- -t "wow!"', 'npm test -- -t "^a"', 'npm test -- -t "a\nb"', 'npm run build && npm test -- -t "100%"'])
    assert.equal(hook(event(c)).stdout, '', c)
  // Only the arguments of the heavy run count: the rest is never wrapped.
  assert.ok(hook(event('echo "100%" && npm test')).stdout.includes('deny'))
})

test('the lead is told to rerun with the prefix the queue names', () => {
  assert.ok(readFileSync(new URL('../director/lead.md', import.meta.url), 'utf8').includes('rerun with the prefix it names'))
})

test('only slot.mjs itself acts when run, however its path is written', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-slot-main-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const other = join(dir, 'slot.mjs')
  writeFileSync(other, `import ${JSON.stringify(new URL('../hooks/slot.mjs', import.meta.url).href)}\n`)
  const quiet = spawnSync(process.execPath, [other, 'git', 'push'], { env: cleanEnv(), encoding: 'utf8' })
  assert.equal(quiet.status, 0)
  assert.equal(quiet.stderr, '')
  for (const path of [slot, slot.replace(/\//g, '\\'), relative(process.cwd(), slot)])
    assert.equal(spawnSync(process.execPath, [path, 'git', 'push'], { env: cleanEnv() }).status, 2, path)
})

test('the wrapper refuses anything that is not a heavy run, and arguments cmd.exe could reread', () => {
  for (const args of [
    ['git', 'push'], ['npm', 'publish'], ['npm', 'run', 'deploy'], ['rm', '-rf', 'x'], ['CI=1', 'npm', 'test'], ['cd', 'x', '&&', 'npm', 'test'],
    ['npx', '-c', 'git push', 'vitest'], ['node', '-e', '1', '--test'], ['bash', '-c', 'npm test'], ['C:/x/npm', 'test'], [],
    ['npm', 'test', 'a"b'], ['npm', 'test', '%PATH%'], ['npm', 'test', 'a!b'], ['npm', 'test', 'a^b'], ['npm', 'test', 'a\nb']
  ]) {
    const r = spawnSync(process.execPath, [slot, ...args], { env: cleanEnv(), encoding: 'utf8' })
    assert.equal(r.status, 2, JSON.stringify(args))
    assert.ok(r.stderr.trim(), JSON.stringify(args))
  }
})

test('the wrapper refuses what the guard would ask about once unwrapped, or cannot check, and runs nothing', { timeout: 60_000 }, async (t) => {
  const p = project(t, 10)
  const rules = join(p.dir, 'rules.json')
  const broken = join(p.dir, 'broken.json')
  writeFileSync(broken, 'not json')
  const refused = async (file: string, args: string[] = []) => {
    const r = wrapper(p.dir, 'r', { JARVIS_RULES: file }, args)
    assert.equal(await r.done, 2, `${file} ${args.join(' ')}`)
    assert.match(r.stderr(), /without the wrapper/)
  }
  // Anchored at the start, so the guard cannot match it against the wrapper's own text.
  writeFileSync(rules, JSON.stringify([{ kind: 'command', reason: 'the live shop', pattern: '^node --test' }]))
  assert.equal(needsUser('Bash', { command: `${wrap} node --test` }, [{ kind: 'command', reason: 'x', re: /^node --test/i }]), null)
  await refused(rules)
  // An argument with a space is checked quoted, as it was written.
  writeFileSync(rules, JSON.stringify([{ kind: 'command', reason: 'the live shop', pattern: '^node --test --test-name-pattern "live shop"$' }]))
  await refused(rules, ['--test-name-pattern', 'live shop'])
  await refused(broken)
  assert.deepEqual(p.marks(), [])
  // Another rule, or words the guard ignores inside quotes (the hook would send such a run straight back), still run.
  // No glob before the `|`: a quoted text holding `|` is read as commands, and a glob in a command word asks.
  assert.equal(await wrapper(p.dir, 'o', { JARVIS_RULES: rules }, ['--test-name-pattern', 'x|npm publish']).done, 0)
  assert.equal(p.marks().length, 2)
})

/** A folder whose one test file notes when it starts and ends, taking `ms` in between. `node --test` there is heavy. */
function project(t: { after: (f: () => void) => void }, ms: number, fail = false): { dir: string; marks: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-slot-'))
  const log = join(dir, 'log.txt')
  writeFileSync(join(dir, 'a.test.mjs'), `import { appendFileSync } from 'node:fs'
const mark = (w) => appendFileSync(${JSON.stringify(log)}, w + ' ' + process.env.RUN + ' ' + process.env.JARVIS_SLOT_HELD + '\\n')
mark('start')
await new Promise((r) => setTimeout(r, ${ms}))
mark('end')
${fail ? 'process.exit(1)' : ''}
`)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  return { dir, marks: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
}

const pipe = (what: string): string => `\\\\.\\pipe\\jarvis-slot-test-${process.pid}-${what}-`

function wrapper(dir: string, run: string, env: Record<string, string>, args: string[] = []) {
  const child = spawn(process.execPath, [slot, 'node', '--test', ...args], { cwd: dir, env: cleanEnv({ ...env, RUN: run }) })
  let stderr = ''
  child.stderr.on('data', (c) => (stderr += c))
  child.stdout.resume()
  const done = new Promise<number | null>((r) => child.on('close', r))
  return { child, done, stderr: () => stderr }
}

async function until(what: () => boolean): Promise<void> {
  const end = Date.now() + 20_000
  while (!what()) {
    assert.ok(Date.now() < end, 'timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

test('with a cap of 1 two runs do not overlap, and the second says it is waiting once', { timeout: 60_000 }, async (t) => {
  const p = project(t, 1500)
  const env = { JARVIS_HEAVY_RUNS: '1', JARVIS_SLOT_PIPE: pipe('one') }
  const a = wrapper(p.dir, 'a', env)
  await until(() => p.marks().length >= 1)
  const b = wrapper(p.dir, 'b', env)
  assert.deepEqual(await Promise.all([a.done, b.done]), [0, 0])
  assert.deepEqual(p.marks(), ['start a 1', 'end a 1', 'start b 1', 'end b 1'])
  assert.equal(a.stderr(), '')
  assert.equal(b.stderr().trim().split('\n').length, 1, b.stderr())
})

test('a killed holder frees its slot', { timeout: 60_000 }, async (t) => {
  const slow = project(t, 30_000)
  const quick = project(t, 10)
  const env = { JARVIS_HEAVY_RUNS: '1', JARVIS_SLOT_PIPE: pipe('killed') }
  const a = wrapper(slow.dir, 'a', env)
  await until(() => slow.marks().length >= 1)
  const b = wrapper(quick.dir, 'b', env)
  await until(() => b.stderr().includes('waiting'))
  assert.deepEqual(quick.marks(), [])
  spawnSync('taskkill', ['/T', '/F', '/PID', String(a.child.pid)])
  assert.equal(await b.done, 0)
  assert.equal(quick.marks().length, 2)
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Windows cannot send another process a signal it can catch, so a preload inside the wrapper raises it.
for (const how of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK', 'exit'])
  test(`a wrapper ended by ${how} takes the whole run with it`, { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-slot-tree-'))
    const pidFile = join(dir, 'pid.txt')
    const trigger = join(dir, 'go')
    writeFileSync(join(dir, 'a.test.mjs'), `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
await new Promise((r) => setTimeout(r, 30_000))
`)
    const preload = join(dir, 'preload.mjs')
    const raise = how === 'exit' ? 'process.exit(3)' : `process.emit('${how}', '${how}')`
    writeFileSync(preload, `import { existsSync } from 'node:fs'
const timer = setInterval(() => { if (existsSync(${JSON.stringify(trigger)})) { clearInterval(timer); ${raise} } }, 50)
timer.unref()
`)
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, slot, 'node', '--test'], { cwd: dir, env: cleanEnv(), stdio: 'ignore' })
    let pid = 0
    t.after(() => {
      if (pid && alive(pid)) spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)])
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    })
    await until(() => existsSync(pidFile) && (pid = Number(readFileSync(pidFile, 'utf8'))) > 0)
    writeFileSync(trigger, '')
    // Within until()'s limit, which is shorter than the run: ending because the run finished does not count.
    await until(() => child.exitCode !== null)
    await until(() => !alive(pid))
  })

test('no wait with room, with a slot already held, with no cap, or when the slot cannot be made; the exit code is the run\'s', { timeout: 60_000 }, async (t) => {
  const slow = project(t, 30_000)
  const env = { JARVIS_HEAVY_RUNS: '1', JARVIS_SLOT_PIPE: pipe('full') }
  const holder = wrapper(slow.dir, 'h', env)
  await until(() => slow.marks().length >= 1)
  const quick = project(t, 10)
  for (const e of [
    { ...env, JARVIS_HEAVY_RUNS: '2' },
    { ...env, JARVIS_SLOT_HELD: '1' },
    { ...env, JARVIS_HEAVY_RUNS: '0' },
    { JARVIS_SLOT_PIPE: env.JARVIS_SLOT_PIPE },
    { JARVIS_HEAVY_RUNS: '1', JARVIS_SLOT_PIPE: 'Z:\\no\\such\\place-' }
  ] as Record<string, string>[]) {
    const r = wrapper(quick.dir, 'q', e)
    assert.equal(await r.done, 0, JSON.stringify(e))
    assert.ok(!r.stderr().includes('waiting'), JSON.stringify(e))
  }
  assert.equal(quick.marks().length, 10)
  const bad = project(t, 10, true)
  assert.equal(await wrapper(bad.dir, 'f', {}).done, 1)
  // Spaces and cmd.exe metacharacters reach the program as one argument.
  const odd = project(t, 10)
  assert.equal(await wrapper(odd.dir, 'o', {}, ['--test-name-pattern', 'x| a & echo (x) > y']).done, 0)
  assert.ok(!existsSync(join(odd.dir, 'y')))
  spawnSync('taskkill', ['/T', '/F', '/PID', String(holder.child.pid)])
  await holder.done
})

test('a run waits while the hold file is fresh, says so once, and starts when it goes', { timeout: 60_000 }, async (t) => {
  const p = project(t, 10)
  const hold = join(p.dir, 'heavy-hold')
  writeFileSync(hold, '')
  const refresh = setInterval(() => writeFileSync(hold, ''), 1000)
  t.after(() => clearInterval(refresh))
  const r = wrapper(p.dir, 'a', { JARVIS_HEAVY_RUNS: '1', JARVIS_SLOT_PIPE: pipe('hold'), JARVIS_HEAVY_HOLD: hold })
  await until(() => r.stderr().includes('short of resources'))
  await new Promise((done) => setTimeout(done, 2500))
  assert.deepEqual(p.marks(), [])
  clearInterval(refresh)
  rmSync(hold)
  assert.equal(await r.done, 0)
  assert.equal(p.marks().length, 2)
  assert.equal(r.stderr().trim().split('\n').length, 1, r.stderr())
  assert.match(r.stderr(), /is being held.*run_in_background/)
})

test('a stale or missing hold file, a nested run and no queue never wait', { timeout: 60_000 }, async (t) => {
  const p = project(t, 10)
  const stale = join(p.dir, 'stale')
  const fresh = join(p.dir, 'fresh')
  writeFileSync(stale, '')
  utimesSync(stale, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000))
  writeFileSync(fresh, '')
  const base = { JARVIS_HEAVY_RUNS: '1', JARVIS_SLOT_PIPE: pipe('stale') }
  for (const e of [
    { ...base, JARVIS_HEAVY_HOLD: stale },
    { ...base, JARVIS_HEAVY_HOLD: join(p.dir, 'none') },
    { ...base, JARVIS_HEAVY_HOLD: 'Z:\\no\\such\\file' },
    { ...base, JARVIS_HEAVY_HOLD: fresh, JARVIS_SLOT_HELD: '1' },
    { ...base, JARVIS_HEAVY_HOLD: fresh, JARVIS_HEAVY_RUNS: '0' }
  ] as Record<string, string>[]) {
    utimesSync(fresh, new Date(), new Date())
    const r = wrapper(p.dir, 'q', e)
    assert.equal(await r.done, 0, JSON.stringify(e))
    assert.equal(r.stderr(), '', JSON.stringify(e))
  }
  assert.equal(p.marks().length, 10)
})

test('the guard treats a wrapped run the same as the bare one', () => {
  for (const c of ['npm run check', 'npm test', 'cargo build'])
    for (const tool of ['Bash', 'PowerShell']) {
      assert.equal(needsUser(tool, { command: `${wrap} ${c}` }), needsUser(tool, { command: c }), c)
      assert.equal(needsUser(tool, { command: `node "C:/apps/jarvis/hooks/slot.mjs" ${c}` }), null, c)
      assert.equal(needsUser(tool, { command: `${wrap} ${c}` }), null, c)
    }
})
