import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { phoneResumeAsked } from '../src/main/phoneResume.ts'

const AT = '2026-12-04T10:00:00.000Z'
const SINCE = Date.parse('2026-12-04T09:00:00.000Z')

const line = (o: Record<string, unknown> = {}, content: unknown = 'resume'): Record<string, unknown> => ({
  type: 'user',
  origin: { kind: 'human' },
  promptSource: 'sdk',
  clientPlatform: 'desktop_app',
  userType: 'external',
  timestamp: AT,
  message: { role: 'user', content },
  ...o,
})

function asked(lines: unknown[], since = SINCE): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-resume-'))
  const file = path.join(dir, 't.jsonl')
  try {
    fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
    return phoneResumeAsked(file, since)
  } finally {
    fs.rmSync(file, { force: true })
    fs.rmdirSync(dir)
  }
}

test('a resume typed by the user from a remote client counts', () => {
  assert.equal(asked([line()]), true)
})

test('the accepted wordings, as a string or as text blocks', () => {
  for (const w of ['resume', 'Resume', 'RESUME EVERYTHING', 'resume everything', 'resume.', 'Resume everything!', '  resume \n']) {
    assert.equal(asked([line({}, w)]), true, w)
    assert.equal(asked([line({}, [{ type: 'text', text: w }])]), true, w)
  }
})

test('any other wording is rejected', () => {
  for (const w of ['', 'resume?', 'resume..', 'resume!!', 'resume .', 'please resume', 'resume the build', 'resumed', 'resume  everything', 'resume\neverything', "don't resume"]) {
    assert.equal(asked([line({}, w)]), false, JSON.stringify(w))
  }
})

test('content that is not only text blocks is rejected', () => {
  const text = { type: 'text', text: 'resume' }
  const cases: unknown[] = [
    [],
    [text, { type: 'tool_result', content: 'x' }],
    [{ type: 'tool_result', content: 'resume' }],
    [{ type: 'tool_result', text: 'resume' }],
    [text, { type: 'image' }],
    [{ type: 'text' }],
    [text, null],
    ['resume'],
    [text, { type: 'text', text: 'and push' }],
    { type: 'text', text: 'resume' },
    null,
    7,
  ]
  for (const c of cases) assert.equal(asked([line({}, c)]), false, JSON.stringify(c))
})

test('lines that are not the user typing from a remote client are rejected', () => {
  const cases: Array<Record<string, unknown>> = [
    { type: 'assistant' },
    { type: undefined },
    { isMeta: true },
    { isSidechain: true },
    { origin: undefined },
    { origin: null },
    { origin: 'human' },
    { origin: { kind: 'peer' } },
    { origin: { kind: 'task-notification' } },
    { clientPlatform: undefined },
    { clientPlatform: '' },
    { clientPlatform: null },
    { clientPlatform: 1 },
    { promptSource: 'system' },
    { message: undefined },
    { message: null },
    { message: 'resume' },
  ]
  for (const o of cases) assert.equal(asked([line(o)]), false, JSON.stringify(o))
})

test('isMeta and isSidechain set to false are fine', () => {
  assert.equal(asked([line({ isMeta: false, isSidechain: false })]), true)
})

test('only a message later than `since` counts', () => {
  assert.equal(asked([line()], Date.parse(AT) - 1), true)
  assert.equal(asked([line()], Date.parse(AT)), false)
  assert.equal(asked([line()], Date.parse(AT) + 1), false)
  assert.equal(asked([line()], Number.NaN), false)
  for (const timestamp of [undefined, null, '', 'yesterday', Date.parse(AT)]) assert.equal(asked([line({ timestamp })]), false, String(timestamp))
})

test('one good line among others is enough, and broken lines are skipped', () => {
  assert.equal(asked(['not json clientPlatform', '{"clientPlatform":', 'null', '"clientPlatform"', '["clientPlatform"]', '', line({}, 'hello'), line()]), true)
  assert.equal(asked(['{"clientPlatform":', line({}, 'hello'), line({ origin: { kind: 'peer' } })]), false)
})

test('a missing or unreadable transcript is false, never a throw', () => {
  assert.equal(phoneResumeAsked(null, SINCE), false)
  assert.equal(phoneResumeAsked('', SINCE), false)
  assert.equal(phoneResumeAsked(path.join(os.tmpdir(), 'no-such-transcript-for-phone-resume.jsonl'), SINCE), false)
  assert.equal(phoneResumeAsked(os.tmpdir(), SINCE), false)
  assert.equal(asked([]), false)
})
