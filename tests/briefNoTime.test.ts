import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_BRIEF, dueBrief, lateLine, missedBrief, missedText, type BriefKind } from '../src/main/brief.ts'

const off = { ...DEFAULT_BRIEF, enabled: false, timeZone: 'UTC' }
const on = { ...DEFAULT_BRIEF, enabled: true, timeZone: 'UTC' }

test('missedBrief is null when the schedule is off, at any time of day', () => {
  // 2026-03-10 is a Tuesday; check every hour of it.
  for (let h = 0; h < 24; h++) {
    const now = new Date(Date.UTC(2026, 2, 10, h, 5))
    assert.equal(missedBrief(now, off, null), null, `hour ${h}`)
    assert.equal(dueBrief(now, off, null), null, `hour ${h}`)
  }
})

test('missedBrief still reports a missed brief when the schedule is on', () => {
  const now = new Date(Date.UTC(2026, 2, 10, 15, 0))
  assert.equal(missedBrief(now, on, null)?.kind, 'daily')
})

test('the wording helpers contain no clock time', () => {
  for (const kind of ['daily', 'weekly'] as BriefKind[]) {
    for (const text of [lateLine(kind), missedText(kind)]) {
      assert.ok(text.length > 0)
      assert.doesNotMatch(text, /\d{1,2}:\d{2}/)
    }
  }
  assert.match(missedText('daily'), /Run it now\?$/)
  assert.match(lateLine('weekly'), /recap/)
})
