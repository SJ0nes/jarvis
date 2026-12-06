import { test } from 'node:test'
import assert from 'node:assert/strict'
import { delivered, deliveredInTranscript, promptedSince, stepGoalWatch, undeliveredLine, workedSince, newScan, scanSince, ENTER_AFTER_MS, RESEND_AFTER_MS, REPORT_AFTER_MS, HOLD_REPORT_MS, type GoalWatch } from '../src/main/goalWatch.ts'

const sent = 'New goal from Jarvis (replaces the last one): New task on the recipe app\nwith more lines'

test('delivered: prompt starts with the first 80 chars of what was sent, whitespace-normalised', () => {
  assert.equal(delivered(sent, 'New goal from Jarvis (replaces the last one):   New task on the recipe app with more lines and extra'), true)
  assert.equal(delivered(sent, 'something else'), false)
  assert.equal(delivered(sent, `Context: ${sent}`), false)
})

test('delivered: a slash command never counts (real incident)', () => {
  const s = 'New goal from Jarvis (replaces the last one): New task on X'
  const p = `/compact Keep only what this next goal needs: New task on X\n${s}`
  assert.equal(delivered(s, p), false)
  assert.equal(delivered('/compact x', '/compact x'), false)
})

const ts = (ms: number) => new Date(ms).toISOString()
const line = (o: object) => JSON.stringify(o)

test('deliveredInTranscript: string and array user prompts, after sentAt', () => {
  const at = 1_000_000
  assert.equal(deliveredInTranscript([line({ type: 'user', timestamp: ts(at + 500), message: { content: sent } })], sent, at), true)
  assert.equal(deliveredInTranscript([line({ type: 'user', timestamp: ts(at + 500), message: { content: [{ type: 'text', text: sent }] } })], sent, at), true)
  assert.equal(deliveredInTranscript([line({ type: 'user', timestamp: ts(at - 5000), message: { content: sent } })], sent, at), false)
})

test('deliveredInTranscript: queued_command attachment counts; task notifications, meta and commands do not', () => {
  const at = 1_000_000
  const q = (prompt: string, commandMode = 'prompt') => line({ type: 'attachment', timestamp: ts(at + 9000), attachment: { type: 'queued_command', prompt, commandMode } })
  assert.equal(deliveredInTranscript([q(sent)], sent, at), true)
  assert.equal(deliveredInTranscript([q(sent, 'task-notification')], sent, at), false)
  assert.equal(deliveredInTranscript([line({ type: 'user', isMeta: true, timestamp: ts(at + 1), message: { content: sent } })], sent, at), false)
  assert.equal(deliveredInTranscript([line({ type: 'user', timestamp: ts(at + 1), message: { content: `<command-name>/x</command-name>${sent}` } })], sent, at), false)
  assert.equal(deliveredInTranscript(['not json', ''], sent, at), false)
})

const wrap = (s: string) => `\n\n<pasted_content id="e1a8">\n${s}\n</pasted_content id="e1a8">`

test('delivered: a goal wrapped in pasted_content tags counts', () => {
  const at = 1_000_000
  const p = wrap(sent)
  assert.equal(delivered(sent, p), true)
  assert.equal(deliveredInTranscript([line({ type: 'user', timestamp: ts(at + 500), message: { content: p } })], sent, at), true)
})

test('delivered: a goal split across several pasted_content blocks counts', () => {
  const at = 1_000_000
  const long = `New goal from Jarvis (replaces the last one): ${'tidy the sample catalogue and check every entry. '.repeat(60)}`
  // Splits fall mid-word; the last chunk is unwrapped.
  const p = `${wrap(long.slice(0, 1003))}\n\n${wrap(long.slice(1003, 2005))}\n\n${long.slice(2005)}`
  assert.equal(delivered(long, p), true)
  assert.equal(deliveredInTranscript([line({ type: 'user', timestamp: ts(at + 500), message: { content: p } })], long, at), true)
})

test('delivered: a split inside the first 80 characters still counts', () => {
  // Mid-word, and again on a space.
  assert.equal(delivered(sent, `${wrap(sent.slice(0, 33))}\n\n${wrap(sent.slice(33))}`), true)
  assert.equal(delivered(sent, `${wrap(sent.slice(0, 9))}\n\n${sent.slice(9)}`), true)
  assert.equal(delivered(sent, `${wrap('something else')}\n\n${wrap(sent)}`), false)
})

test('workedSince: a real main-chain assistant record after the time', () => {
  const at = 1_000_000
  const a = (ms: number, more: object = {}) => line({ type: 'assistant', timestamp: ts(ms), message: { content: [] }, ...more })
  assert.equal(workedSince([a(at + 1)], at), true)
  assert.equal(workedSince([a(at - 5000)], at), false)
  assert.equal(workedSince([a(at + 1, { isSidechain: true })], at), false)
  assert.equal(workedSince([a(at + 1, { isApiErrorMessage: true })], at), false)
  assert.equal(workedSince([a(at + 1, { message: { model: '<synthetic>' } })], at), false)
  assert.equal(workedSince([line({ type: 'user', timestamp: ts(at + 1), message: { content: 'x' } }), 'not json', ''], at), false)
})

test('workedSince: work that follows a task notification does not count, unless work came before it', () => {
  const at = 1_000_000
  const a = (ms: number) => line({ type: 'assistant', timestamp: ts(ms), message: { content: [] } })
  const note = '<task-notification>\n<task-id>a1</task-id>\n</task-notification>'
  const asUser = line({ type: 'user', timestamp: ts(at + 10), origin: { kind: 'task-notification' }, message: { content: note } })
  const asQueued = line({ type: 'attachment', timestamp: ts(at + 10), attachment: { type: 'queued_command', prompt: note, commandMode: 'task-notification' } })
  for (const n of [asUser, asQueued]) {
    assert.equal(workedSince([n, a(at + 20)], at), false)
    assert.equal(workedSince([a(at + 5), n, a(at + 20)], at), true)
  }
  // One from before the time whose turn was still unanswered then: what follows is its answer.
  const old = line({ type: 'user', timestamp: ts(at - 5000), message: { content: note } })
  assert.equal(workedSince([old, a(at + 20)], at), false)
  const midTurn = line({ type: 'assistant', timestamp: ts(at - 4000), message: { stop_reason: 'tool_use', content: [] } })
  assert.equal(workedSince([old, midTurn, a(at + 20)], at), false)
  // Answered before the time, or followed by another prompt: it says nothing about what came later.
  const ended = line({ type: 'assistant', timestamp: ts(at - 4000), message: { stop_reason: 'end_turn', content: [] } })
  const duration = line({ type: 'system', subtype: 'turn_duration', timestamp: ts(at - 3000) })
  const prompt = line({ type: 'user', timestamp: ts(at - 3000), message: { content: 'go' } })
  for (const over of [ended, duration, prompt]) assert.equal(workedSince([old, over, a(at + 20)], at), true)
})

test('workedSince: with the start cut off and no turn boundary before the time, only a later prompt makes work count', () => {
  const at = 1_000_000
  const a = (ms: number, stop = 'tool_use') => line({ type: 'assistant', timestamp: ts(ms), message: { stop_reason: stop, content: [] } })
  const result = line({ type: 'user', timestamp: ts(at - 4000), message: { content: [{ type: 'tool_result', content: 'ok' }] } })
  const prompt = line({ type: 'user', timestamp: ts(at + 30), message: { content: 'go' } })
  assert.equal(workedSince([result, a(at + 20)], at, true), false)
  assert.equal(workedSince([a(at + 20)], at, true), false)
  assert.equal(workedSince([result, a(at + 20), prompt, a(at + 40)], at, true), true)
  assert.equal(workedSince([result, a(at - 3000, 'end_turn'), a(at + 20)], at, true), true)
})

test('scanSince: fed in pieces, it ends where one read of the whole would', () => {
  const at = 1_000_000
  const old = line({ type: 'user', timestamp: ts(at - 5000), message: { content: '<task-notification>\n</task-notification>' } })
  const a = line({ type: 'assistant', timestamp: ts(at + 20), message: { content: [] } })
  const prompt = line({ type: 'user', timestamp: ts(at + 10), message: { content: 'go' } })
  assert.equal(scanSince(scanSince(newScan(), [old], at), [a], at).worked, false)
  assert.equal(scanSince(scanSince(newScan(), [prompt], at), [a], at).worked, true)
  assert.equal(scanSince(scanSince(newScan(), [prompt], at), [a], at).prompted, true)
  assert.equal(scanSince(newScan(), [old], at).worked, null)
})

test('promptedSince: a prompt that is not a task notification, from the time on', () => {
  const at = 1_000_000
  const u = (content: unknown, more: object = {}) => line({ type: 'user', timestamp: ts(at + 10), message: { content }, ...more })
  assert.equal(promptedSince([u('go')], at), true)
  assert.equal(promptedSince([u([{ type: 'text', text: 'go' }])], at), true)
  assert.equal(promptedSince([line({ type: 'attachment', timestamp: ts(at + 10), attachment: { type: 'queued_command', prompt: 'go', commandMode: 'prompt' } })], at), true)
  assert.equal(promptedSince([u('<task-notification>\n</task-notification>')], at), false)
  assert.equal(promptedSince([u([{ type: 'tool_result', content: 'ok' }])], at), false)
  assert.equal(promptedSince([u('go', { isMeta: true }), u('go', { isSidechain: true }), u('go', { isCompactSummary: true })], at), false)
  assert.equal(promptedSince([line({ type: 'user', timestamp: ts(at - 5000), message: { content: 'go' } })], at), false)
})

test('stepGoalWatch: time at the prompt adds up across self-woken turns, and nothing happens during one', () => {
  let r = stepGoalWatch(w0, true, 5000)
  const actions: string[] = []
  // 30 s at the prompt, then a 10 s turn the lead woke itself for, over and over.
  for (let at = 5000; at < 5000 + 200_000; at += 40_000) {
    for (const [offset, atPrompt] of [[0, true], [25_000, true], [30_000, false], [35_000, false]] as const) {
      r = stepGoalWatch(r.w, atPrompt, at + offset, false, true)
      if (!atPrompt) assert.equal(r.action, 'none')
      else if (r.action !== 'none') actions.push(r.action)
    }
  }
  assert.deepEqual(actions, ['enter', 'resend', 'report'])
  // Any other turn starts the clock again.
  let other = stepGoalWatch(w0, true, 5000)
  other = stepGoalWatch(other.w, false, 35_000, false, true)
  other = stepGoalWatch(other.w, false, 40_000)
  other = stepGoalWatch(other.w, true, 50_000)
  assert.equal(stepGoalWatch(other.w, true, 50_000 + ENTER_AFTER_MS - 1).action, 'none')
})

test('stepGoalWatch: holding the report leaves Enter and retype alone, and only holds for so long', () => {
  let r = stepGoalWatch(w0, true, 5000, true)
  r = stepGoalWatch(r.w, true, 5000 + ENTER_AFTER_MS, true)
  assert.equal(r.action, 'enter')
  r = stepGoalWatch(r.w, true, 5000 + RESEND_AFTER_MS, true)
  assert.equal(r.action, 'resend')
  r = stepGoalWatch(r.w, true, 5000 + REPORT_AFTER_MS, true)
  assert.equal(r.action, 'none')
  assert.equal(stepGoalWatch(r.w, true, 5000 + REPORT_AFTER_MS, false).action, 'report')
  assert.equal(stepGoalWatch(r.w, true, w0.sentAt + HOLD_REPORT_MS - 1, true).action, 'none')
  assert.equal(stepGoalWatch(r.w, true, w0.sentAt + HOLD_REPORT_MS, true).action, 'report')
})

test('undeliveredLine: with something still running it does not claim the lead never started', () => {
  const l = undeliveredLine('Shop', 'lead-shop', 'goal', 15, true)
  assert.match(l, /may not have reached.*still running/)
  assert.doesNotMatch(l, /has not picked up|not started/)
})

const w0: GoalWatch ={ text: 'g', sentAt: 1000, promptSince: null, step: 0 }

test('stepGoalWatch: clock runs only at the prompt; ladder enter, resend, report once', () => {
  let r = stepGoalWatch(w0, true, 5000)
  assert.equal(r.w.promptSince, 5000)
  assert.equal(r.action, 'none')
  r = stepGoalWatch(r.w, true, 5000 + ENTER_AFTER_MS - 1)
  assert.equal(r.action, 'none')
  r = stepGoalWatch(r.w, true, 5000 + ENTER_AFTER_MS)
  assert.equal(r.action, 'enter')
  assert.equal(r.w.step, 1)
  r = stepGoalWatch(r.w, true, 5000 + RESEND_AFTER_MS - 1)
  assert.equal(r.action, 'none')
  r = stepGoalWatch(r.w, true, 5000 + RESEND_AFTER_MS)
  assert.equal(r.action, 'resend')
  assert.equal(r.w.step, 2)
  r = stepGoalWatch(r.w, true, 5000 + REPORT_AFTER_MS)
  assert.equal(r.action, 'report')
  assert.equal(r.w.step, 3)
  r = stepGoalWatch(r.w, true, 5000 + REPORT_AFTER_MS * 10)
  assert.equal(r.action, 'none')
})

test('stepGoalWatch: busy resets the clock; promptSince is never before sentAt', () => {
  let r = stepGoalWatch(w0, true, 5000)
  r = stepGoalWatch(r.w, false, 30_000)
  assert.equal(r.w.promptSince, null)
  assert.equal(r.action, 'none')
  r = stepGoalWatch(r.w, true, 100_000)
  assert.equal(r.w.promptSince, 100_000)
  assert.equal(r.action, 'none')
  r = stepGoalWatch(r.w, false, 200_000)
  assert.equal(r.action, 'none')
  assert.equal(stepGoalWatch({ ...w0, sentAt: 9000 }, true, 5000).w.promptSince, 9000)
})

test('undeliveredLine names the lead, kind and minutes', () => {
  const l = undeliveredLine('Shop', 'lead-shop', 'goal', 3)
  assert.match(l, /Shop \(lead-shop\) has not picked up the goal it was sent 3 min ago/)
  assert.match(undeliveredLine('Shop', 'lead-shop', 'message', 3), /the message/)
})
