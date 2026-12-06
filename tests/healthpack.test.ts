import { test } from 'node:test'
import assert from 'node:assert/strict'
import { healthPack } from '../src/main/healthPack.ts'
import { FetchError } from '../src/main/connectors/http.ts'
import type { Health } from '../src/main/connectors/garmin.ts'

const now = new Date('2026-11-24T07:00:00Z')
const h: Health = {
  from: '2026-11-22', to: '2026-11-24',
  steps: [{ calendarDate: '2026-11-23', totalSteps: 8123 }],
  sleep: [{ id: 1, calendarDate: '2026-11-23', sleepTimeSeconds: 7 * 3600 + 1800, sleepStartTimestampGMT: null, sleepEndTimestampGMT: null }],
  activities: []
}

test('no Garmin key gives one plain not-set-up line with how to set it up, and no order to tell the user', async () => {
  const t = await healthPack(undefined, { now, timeZone: 'UTC' })
  assert.match(t, /n\/a \(GARMIN-NOT-CONNECTED\): Garmin is not set up\./)
  assert.match(t, /Settings, Connectors/)
  assert.doesNotMatch(t, /Tell the user/)
  assert.equal(t.trim().split('\n').length, 2) // the heading and the one line
})

test("yesterday's figures are put in the pack, with n/a where Garmin has none", async () => {
  let asked = 0
  const t = await healthPack('k', { now, timeZone: 'UTC', read: async (_k, d) => ((asked = d), h) })
  assert.equal(asked, 3)
  assert.match(t, /Yesterday is 2026-11-23/)
  assert.match(t, /2026-11-23: sleep 7 h 30 min, steps 8123/)
  assert.match(t, /2026-11-22: sleep n\/a \(none recorded\), steps n\/a \(none recorded\)/)
})

test('a failed read reports the real reason, never a figure, and does not throw', async () => {
  const t = await healthPack('secret-key', { now, read: async () => { throw new FetchError('key_rejected', 401) } })
  assert.match(t, /n\/a \(GARMIN-READ-FAILED\): the key was refused/)
  assert.doesNotMatch(t, /secret-key|\d+ h/)
})
