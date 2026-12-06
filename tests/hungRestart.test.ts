// The unattended run's hung-goal watch: when to send Escape, when to carry on and when to tell the Director.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ESC_TAKE_MS, RUN_HUNG_MS, stepHungRestart, type HungRestart } from '../src/main/goalWatch.ts'
import { longCallOpen } from '../src/main/idleWhy.ts'

const say = (id: string, block: object, extra: object = {}): string => JSON.stringify({ type: 'assistant', message: { id, content: [block] }, ...extra })
const use = (id: string, name: string): object => ({ type: 'tool_use', id, name, input: {} })
const result = (id: string): string => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })

test('a call with no 10 min cap still unanswered is not a hang', () => {
  assert.equal(longCallOpen([say('m1', use('a', 'mcp__db__query'))]), true)
  assert.equal(longCallOpen([say('m1', use('a', 'Agent')), 'torn {']), true)
  // Bash and PowerShell cannot run past the watch's own wait.
  assert.equal(longCallOpen([say('m1', use('a', 'Bash'))]), false)
  assert.equal(longCallOpen([say('m1', use('a', 'PowerShell'))]), false)
  assert.equal(longCallOpen([say('m1', use('a', 'mcp__db__query')), result('a')]), false)
  // One message's parallel calls are separate records: any of them may be the one still out.
  assert.equal(longCallOpen([say('m1', use('a', 'mcp__db__query')), say('m1', use('b', 'Bash')), result('b')]), true)
  assert.equal(longCallOpen([say('m1', use('a', 'mcp__db__query')), say('m2', { type: 'thinking', thinking: 'x' })]), false)
  assert.equal(longCallOpen([say('m1', { type: 'text', text: 'x' })]), false)
  // A helper's call is on its own chain.
  assert.equal(longCallOpen([say('m1', { type: 'text', text: 'x' }), say('s1', use('z', 'mcp__db__query'), { isSidechain: true })]), false)
  assert.equal(longCallOpen([]), false)
})

const look = { now: 1_000_000, turn: 100, allowed: true, quietMs: RUN_HUNG_MS, interrupted: false }
const escaped: HungRestart = { taskId: 't1', run: 'r', turn: 100, escAt: look.now - 10_000, minutes: 11, step: 'escaped' }

test('Escape only for an allowed lead with nothing written for 11 minutes', () => {
  assert.equal(RUN_HUNG_MS, 11 * 60_000)
  assert.equal(stepHungRestart(undefined, look), 'escape')
  assert.equal(stepHungRestart(undefined, { ...look, quietMs: RUN_HUNG_MS - 1 }), 'none')
  // Outside a run, not in it, paused or held: all of that is `allowed`.
  assert.equal(stepHungRestart(undefined, { ...look, allowed: false }), 'none')
  assert.equal(stepHungRestart(undefined, { ...look, interrupted: true }), 'none')
})

test('nothing is typed until the interrupt is confirmed, and an Escape not taken in 60 s is told', () => {
  assert.equal(stepHungRestart(escaped, look), 'none')
  assert.equal(stepHungRestart(escaped, { ...look, interrupted: true }), 'carry-on')
  // Past the 30 s in which a panel pause counts as Jarvis's own.
  assert.equal(stepHungRestart({ ...escaped, escAt: look.now - 45_000 }, { ...look, interrupted: true }), 'carry-on')
  assert.equal(stepHungRestart({ ...escaped, escAt: look.now - ESC_TAKE_MS }, look), 'not-taken')
  assert.equal(stepHungRestart(escaped, { ...look, allowed: false, interrupted: true }), 'drop')
  assert.equal(stepHungRestart(escaped, { ...look, turn: 200 }), 'drop')
})

test('once per task: a second hang is told, never restarted, and after telling nothing more happens', () => {
  const used: HungRestart = { ...escaped, step: 'used' }
  assert.equal(stepHungRestart(used, look), 'hung-again')
  assert.equal(stepHungRestart(used, { ...look, quietMs: 60_000 }), 'none')
  assert.equal(stepHungRestart(used, { ...look, allowed: false }), 'none')
  assert.equal(stepHungRestart(used, { ...look, interrupted: true }), 'none')
  const told: HungRestart = { ...escaped, step: 'told' }
  assert.equal(stepHungRestart(told, look), 'none')
  assert.equal(stepHungRestart(told, { ...look, interrupted: true }), 'none')
})
