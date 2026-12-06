import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkModels, modelCheckArgs, runCli, type ModelRan } from '../src/main/modelCheck.ts'

const ok = (...used: string[]): ModelRan => ({ code: 0, out: JSON.stringify({ type: 'result', is_error: false, result: 'ok', modelUsage: Object.fromEntries(used.map((m) => [m, {}])) }), err: '' })
const answering = (seen: string[]) => async (m: string): Promise<ModelRan> => {
  seen.push(m)
  return ok(`claude-${m}-9`)
}
const errorAnswer = (result: string, code = 1): ModelRan => ({ code, out: JSON.stringify({ type: 'result', is_error: true, result }), err: '' })
const none = { refused: [], unchecked: [] }

test('each distinct model is checked once, and auto means fable and sonnet', async () => {
  const seen: string[] = []
  assert.deepEqual(await checkModels(['auto', 'sonnet', 'fable', 'sonnet'], answering(seen)), none)
  assert.deepEqual(seen.sort(), ['fable', 'sonnet'])
})

test('no models, no runs', async () => {
  const seen: string[] = []
  assert.deepEqual(await checkModels([], answering(seen)), none)
  assert.deepEqual(seen, [])
})

test('only a clear "not available to you" answer refuses the choice', async () => {
  for (const said of [
    "There's an issue with the selected model (no-such-model). It may not exist or you may not have access to it. Run --model to pick a different model.",
    'API Error: model not available on your plan',
    'This model is not included in your current subscription.',
    'Claude Fable is a premium model and it is not available with the Pro plan',
    'The model claude-opus-4.1 isn’t available on this plan',
    'You do not have access to the model.',
    "Error\nyou don't have access to this model"
  ]) {
    const r = await checkModels(['opus'], async () => errorAnswer(said))
    assert.equal(r.refused.length, 1, said)
    assert.deepEqual(r.unchecked, [], said)
  }
})

test('a refusal on stderr or stdout counts too', async () => {
  for (const r of [{ code: 1, out: '', err: 'warning\nthe model is not available on your plan' }, { code: 1, out: 'You do not have access to the model', err: '' }]) {
    const { refused } = await checkModels(['opus'], async () => r)
    assert.equal(refused.length, 1)
    assert.match(refused[0], /: (the model is not available on your plan|You do not have access to the model)$/)
  }
})

test('a refusal names the model and gives the first error line, trimmed to 200 characters', async () => {
  const long = `The model is not available on your plan ${'x'.repeat(300)}`
  const { refused } = await checkModels(['fable', 'sonnet'], async (m) => (m === 'fable' ? { code: 1, out: '', err: `\n${long}\nsecond line` } : ok('claude-sonnet-9')))
  assert.equal(refused.length, 1)
  assert.match(refused[0], /^a model other than Fable \(it may not be on this Claude plan, so pick another\): /)
  assert.ok(refused[0].endsWith(`: ${long.slice(0, 200)}`))
  assert.ok(!refused[0].includes('second line'))
})

test('every other failure is unchecked, says why, and never claims the plan lacks the model', async () => {
  const cases: [ModelRan, RegExp][] = [
    [errorAnswer("You've hit your usage limit\nmore"), /: You've hit your usage limit$/],
    [errorAnswer('API Error: Connection error.', 0), /Connection error/],
    [errorAnswer('Web search is not available on your plan'), /Web search/],
    [errorAnswer('Web search failed: it is not included in your plan'), /Web search/],
    [{ code: 1, out: '', err: `${'y'.repeat(300)}` }, new RegExp(`: y{200}$`)],
    [{ code: null, out: '', err: '', why: 'it did not answer in time' }, /it did not answer in time/],
    [{ code: 0, out: 'hello', err: '' }, /hello/],
    [{ code: 3, out: '', err: '' }, /no readable answer \(exit code 3\)/],
    [ok('claude-sonnet-9'), /Claude used another model \(claude-sonnet-9\)/]
  ]
  for (const [ran, why] of cases) {
    const r = await checkModels(['fable'], async () => ran)
    assert.deepEqual(r.refused, [], String(why))
    assert.equal(r.unchecked.length, 1)
    assert.match(r.unchecked[0], /^Fable could not be checked: /)
    assert.match(r.unchecked[0], why)
    assert.doesNotMatch(r.unchecked[0], /may not be on this Claude plan|pick another/)
  }
})

test('an answer without modelUsage passes', async () => {
  assert.deepEqual(await checkModels(['haiku'], async () => ({ code: 0, out: '{"is_error":false,"result":"ok"}', err: '' })), none)
})

test('a runner that throws is unchecked, not a crash', async () => {
  const r = await checkModels(['sonnet'], async () => {
    throw new Error('spawn failed')
  })
  assert.deepEqual(r.refused, [])
  assert.match(r.unchecked[0], /spawn failed/)
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('a timeout kills the whole process tree before it answers', { timeout: 60_000, skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-modelcheck-'))
  const script = join(dir, 'sleeper.cjs')
  const pidFile = join(dir, 'pid')
  // Ends by itself in the end, so a failing run leaves nothing for long.
  writeFileSync(script, "require('node:fs').writeFileSync(__dirname + '/pid', String(process.pid))\nsetTimeout(() => {}, 30000)\n")
  const pid = (): number => Number(readFileSync(pidFile, 'utf8'))
  t.after(() => {
    if (existsSync(pidFile) && alive(pid())) process.kill(pid())
  })
  const r = await runCli('cmd.exe', ['/d', '/c', 'node', script], 10_000)
  assert.equal(r.code, null)
  assert.match(r.why ?? '', /did not answer within 10 seconds/)
  assert.ok(existsSync(pidFile), 'the sleeper never started, so nothing was proved')
  assert.equal(alive(pid()), false)
})

test('the real run uses the CLI headless with no tools and never --bare', () => {
  const a = modelCheckArgs('fable')
  assert.deepEqual(a.slice(0, 6), ['/d', '/c', 'claude', '-p', '--model', 'fable'])
  assert.equal(a[a.indexOf('--tools') + 1], '')
  assert.equal(a[a.indexOf('--output-format') + 1], 'json')
  assert.ok(a.includes('--strict-mcp-config') && a.includes('--restricted'))
  assert.ok(!a.includes('--bare'))
})
