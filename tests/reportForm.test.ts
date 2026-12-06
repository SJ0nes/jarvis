import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checksPassed, reportAsk, reportField, reportState } from '../src/main/reportForm.ts'

test('reportState: the first non-empty line, REPORT and a known state, any case', () => {
  assert.equal(reportState('REPORT progress'), 'progress')
  assert.equal(reportState('report DONE\nAll merged.'), 'done')
  assert.equal(reportState('\n  \nReport Blocked: no access'), 'blocked')
  assert.equal(reportState('REPORT question\nWhich one?'), 'question')
  assert.equal(reportState('REPORT progress\r\nstep 2'), 'progress')
})

test('reportAsk: the trimmed value of the first ask: line, or null', () => {
  assert.equal(reportAsk('REPORT progress\ndid: x\nask: none'), 'none')
  assert.equal(reportAsk('REPORT progress\nASK:   approval to drop the table  \nnext: y'), 'approval to drop the table')
  assert.equal(reportAsk('REPORT progress\r\nask: first\r\nask: second'), 'first')
  assert.equal(reportAsk('ask:'), '')
  assert.equal(reportAsk('REPORT progress\ndid: x'), null)
  assert.equal(reportAsk('REPORT progress\nI ask: nothing'), null)
})

test('reportField: the trimmed value of a header line, or null', () => {
  assert.equal(reportField('REPORT done\ndid: a thing\nchecks:  tests passed  ', 'checks'), 'tests passed')
  assert.equal(reportField('REPORT done\nDID: x', 'did'), 'x')
  assert.equal(reportField('REPORT done\nchecks:', 'checks'), '')
  assert.equal(reportField('REPORT done\ndid: x', 'checks'), null)
})

test('checksPassed: needs a pass word and no fail word, fails closed', () => {
  for (const l of ['tests passed', 'lint ok, build green', 'npm test exit 0', 'All pass']) assert.deepEqual(checksPassed(l), { ok: true }, l)
  for (const l of [null, '', '  ', 'none', 'n/a', 'N/A: no tests', 'lint passed, tests failed', 'tests fail', 'ran them', 'not run']) {
    assert.equal(checksPassed(l).ok, false, String(l))
  }
  assert.deepEqual(checksPassed('tsc 0 errors, 120 tests passed'), { ok: true })
  for (const l of ['not passed', 'did not pass', 'not ok', 'tests skipped, lint ok', "didn't pass, ok", 'never ran, ok', 'tsc errors, ok', 'ok but broken']) {
    assert.equal(checksPassed(l).ok, false, l)
  }
  const r = checksPassed(null)
  assert.ok(!r.ok && r.why.length > 0)
})

test('checksPassed: a zero count reads as passed', () => {
  for (const l of [
    'npm run check passed (2267 tests passed, 0 failing; type check, lint and personal check passed)',
    'passed, 0 fail', 'passed, 0 tests failed', 'passed, 0 failures', 'passed, failed: 0', 'passed (failing=0)',
    'passed, 0 skipped', 'passed, 0 tests skipped', 'passed, skipped=0', 'passed, 0 skips',
    'passed, 0 errors', 'passed, error: 0', 'passed, errors: 0.',
    'passed, 0 cancelled', 'passed, canceled: 0', 'passed,0 failing'
  ]) assert.deepEqual(checksPassed(l), { ok: true }, l)
})

test('checksPassed: what only looks like a zero count, and other failures, stay refused', () => {
  for (const l of [
    '1 failed, 10 passed', '10 failing, tests passed', '2 errors, build passed', 'did not pass, 0 failing',
    'exit status 0 skipped', 'passed, exit code: 0 errors', 'passed, 3 cancelled', 'passed, cancelled', '0 failing',
    'passed, 1.0 failed', 'passed, 1,0 errors', 'passed, v-0 failed', 'passed, failed: 0.5', 'passed, failed: 05', 'passed, failed 0',
    '2 failed: 0 passed', 'passed, 0 failed: 3',
    'build failed: 0 tests passed', 'lint failed: 0 of 12 files passed', 'tests error: 0 passed', 'passed, failed: 0,5'
  ]) assert.equal(checksPassed(l).ok, false, l)
})

test('checksPassed: only skipped tests are refused with the count named', () => {
  const why = (l: string): string => {
    const r = checksPassed(l)
    assert.ok(!r.ok, l)
    return r.why
  }
  const line = 'npm run check passed on this code (2261 tests, 2259 pass, 2 skipped)'
  assert.equal(why(line), `the checks line says they passed and reports nothing failed, but 2 were skipped; check which tests were skipped and why: "${line}"`)
  assert.match(why('passed, 1 test skipped, 0 failing'), /nothing failed, but 1 was skipped;/)
  assert.match(why('passed, skipped: 2'), /but 2 were skipped;/)
  assert.match(why('passed, 2 tests skipped; lint ok, 1 skipped'), /but 2 were skipped, 1 was skipped;/)
  for (const l of ['passed, 1 failed, 2 skipped', 'did not pass, 2 skipped', 'exit status 1 skipped, passed', 'passed, 2 skipped, lint skipped', 'passed, 2 skipped, 1 cancelled', '2 skipped', 'passed, skipped: 2.5']) {
    assert.doesNotMatch(why(l), /nothing failed/, l)
  }
})

test('checksPassed: zero counts of failed, skipped or cancelled pass; any other count of them fails closed', () => {
  for (const l of ['1990 passed, 0 failed, 0 skipped', '12 passed, 0 cancelled', '12 passed, 0 canceled', '0 errors, 0 failures, 3 passed']) {
    assert.deepEqual(checksPassed(l), { ok: true }, l)
  }
  for (const l of ['1990 passed, 1 failed, 0 skipped', '5 passed, 1 skipped', '5 passed, 1 cancelled', '5 passed, 2 canceled', '5 passed, 10 skipped', '5 passed, 10 cancelled', '5 passed, 1.0 skipped', '5 passed, 1,0 failed']) {
    assert.equal(checksPassed(l).ok, false, l)
  }
})

test('checksPassed: a 0 that is an exit code, or sits before its word\'s own count, is not a zero count', () => {
  for (const word of ['failed', 'skipped', 'cancelled', 'canceled']) {
    for (const l of [`pass 12 todo 0 ${word} 3`, `e2e exit 0 ${word}`, `ok, exit code 0 ${word}`, `ok, exit code: 0 ${word}`, `todo 0 ${word}: 3, pass 12`, `todo 0 ${word}=10, pass 12`, `todo 0 ${word} (2), pass 12`]) {
      assert.equal(checksPassed(l).ok, false, l)
    }
    // "0 failed: 0" is left out: main refuses "0 word: N" with any digit after the colon.
    for (const l of [`12 passed, 0 ${word} (0)`, `12 passed,0 ${word}`, `0 ${word}, 12 passed`, `exit 0, 12 passed, 0 ${word}`]) {
      assert.deepEqual(checksPassed(l), { ok: true }, l)
    }
  }
})

test('checksPassed: a comma before a zero is not a decimal, and only forms of cancel count as cancelled', () => {
  for (const l of ['5 passed,0 failed', 'passed (cancel_queued covered)', 'passed, cancelQueued covered']) assert.deepEqual(checksPassed(l), { ok: true }, l)
  for (const word of ['cancel', 'cancels', 'cancelled', 'canceled', 'cancelling', 'cancellation', 'cancellations']) {
    assert.equal(checksPassed(`passed, one ${word}`).ok, false, word)
  }
})

test('reportState: anything else is null', () => {
  assert.equal(reportState(''), null)
  assert.equal(reportState('   \n'), null)
  assert.equal(reportState('REPORT'), null)
  assert.equal(reportState('REPORT finished'), null)
  assert.equal(reportState('REPORT progressing'), null)
  assert.equal(reportState('Here is a REPORT progress'), null)
  assert.equal(reportState('Done.\nREPORT progress'), null)
})
