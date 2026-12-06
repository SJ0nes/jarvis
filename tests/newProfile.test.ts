import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_BRIEF, dueBrief, missedBrief, type BriefSettings } from '../src/main/brief.ts'
import { newProfile } from '../src/main/newProfile.ts'
import { autoOfferDue, defaultProfile, loadProfile, profileFile, saveProfile } from '../src/main/profile.ts'

const empty = (): string => mkdtempSync(join(tmpdir(), 'jarvis-new-'))
const form = { name: 'Alex' }
/** What the core and Settings read: the defaults with the profile's own brief on top. */
const briefOf = (dir: string): BriefSettings => ({ ...DEFAULT_BRIEF, ...loadProfile(dir)!.brief })
const older = (dir: string, extra: object): string => {
  writeFileSync(profileFile(dir), JSON.stringify({ ...defaultProfile(dir, dir), name: 'Alex', ...extra }))
  return dir
}

test('a new profile starts on sonnet, with the brief off and no Auto offer', () => {
  const dir = empty()
  assert.deepEqual(saveProfile(dir, newProfile(dir, form, dir)), [])
  const p = loadProfile(dir)!
  assert.equal(p.directorModel, 'sonnet')
  assert.equal(p.leadModel, 'sonnet')
  assert.equal(p.brief?.enabled, false)
  assert.equal(p.autoOffered, true)
  assert.equal(autoOfferDue(p), false)
  assert.equal(p.projectsRoot, join(dir, 'projects'))
})

test('what the user chose in the form wins over the new-profile defaults', () => {
  const p = newProfile(empty(), { ...form, directorModel: 'auto', leadModel: 'opus' })
  assert.equal(p.directorModel, 'auto')
  assert.equal(p.leadModel, 'opus')
  assert.equal(p.autoOffered, true)
})

test('a new profile has no brief due or missed at any time of a week, recap day included', () => {
  const dir = empty()
  saveProfile(dir, newProfile(dir, form, dir))
  const s = { ...briefOf(dir), timeZone: 'UTC' }
  const on = { ...s, enabled: true }
  let wouldRun = 0
  for (let m = 0; m < 7 * 24 * 60; m += 15) {
    const now = new Date(Date.UTC(2026, 0, 4, 0, m))
    assert.equal(dueBrief(now, s, null), null)
    assert.equal(missedBrief(now, s, null), null)
    if (dueBrief(now, on, null)?.kind === 'weekly') wouldRun++
  }
  // The same week with the brief on does reach the weekly recap, so the loop covers its day.
  assert.ok(wouldRun > 0)
})

test('an existing profile with no brief key still has the brief on', () => {
  const dir = older(empty(), {})
  assert.equal(loadProfile(dir)!.brief, undefined)
  assert.equal(briefOf(dir).enabled, true)
})

test('an existing profile with the brief on keeps it', () => {
  const dir = older(empty(), { brief: { enabled: true, time: '08:00', timeZone: '', speak: false } })
  assert.equal(briefOf(dir).enabled, true)
  assert.equal(briefOf(dir).time, '08:00')
})

test('loading an existing profile leaves its Director model alone', () => {
  for (const directorModel of ['fable', 'auto', 'opus']) assert.equal(loadProfile(older(empty(), { directorModel }))!.directorModel, directorModel)
})
