// The lead limits in Settings: saved to the profile, read back, defaults 2 and 4, bad values refused.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultProfile, leadLimits, loadProfile, saveProfile, setLeadLimits } from '../src/main/profile.ts'

const temp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-limit-settings-'))
const usable = (dir: string) => ({ ...defaultProfile(dir, dir), name: 'Tester' })

test('a missing limit reads as the default, 2 per project and 4 in all', () => {
  assert.deepEqual(leadLimits({}), { leadsPerProject: 2, maxLeads: 4 })
  assert.deepEqual(leadLimits({ leadsPerProject: 0, maxLeads: 1.5 }), { leadsPerProject: 2, maxLeads: 4 })
})

test('saved limits are in the profile file, read back, and update the profile object core holds', () => {
  const dir = temp()
  try {
    const p = usable(dir)
    assert.deepEqual(saveProfile(dir, p), [])
    assert.deepEqual(setLeadLimits(dir, p, 3, 6), [])
    assert.deepEqual(leadLimits(p), { leadsPerProject: 3, maxLeads: 6 })
    const back = loadProfile(dir)
    assert.ok(back)
    assert.deepEqual(leadLimits(back), { leadsPerProject: 3, maxLeads: 6 })
    assert.equal(back.leadsPerProject, 3)
    assert.equal(back.maxLeads, 6)
    // A profile saved without them reads back with the defaults.
    const dir2 = temp()
    try {
      saveProfile(dir2, usable(dir2))
      assert.deepEqual(leadLimits(loadProfile(dir2)!), { leadsPerProject: 2, maxLeads: 4 })
    } finally {
      rmSync(dir2, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a bad limit is refused, nothing is saved and the profile object is unchanged', () => {
  const dir = temp()
  try {
    const p = usable(dir)
    saveProfile(dir, p)
    for (const [a, b] of [[0, 4], [2, 0], [-1, 4], [1.5, 4], [2, NaN], ['3', 4], [2, null], [undefined, 4], [Infinity, 4]] as const) {
      assert.equal(setLeadLimits(dir, p, a, b).length, 1, JSON.stringify([a, b]))
    }
    assert.equal(p.leadsPerProject, undefined)
    assert.equal(p.maxLeads, undefined)
    assert.equal(loadProfile(dir)?.leadsPerProject, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
