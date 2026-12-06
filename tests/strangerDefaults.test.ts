// A stranger's first run: an empty data folder, nothing set up. Each optional feature stays quiet or says how to set it up.
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { archiveDir, lastArchiveText } from '../src/main/archive.ts'
import { DEFAULT_BRIEF, dueBrief, missedBrief } from '../src/main/brief.ts'
import { healthPack } from '../src/main/healthPack.ts'
import { checkModels } from '../src/main/modelCheck.ts'
import { newProfile } from '../src/main/newProfile.ts'
import { loadProfile, saveProfile } from '../src/main/profile.ts'
import { quotes, researchNews } from '../src/main/researchTools.ts'

const now = new Date('2026-11-27T10:00:00Z')
const empty = (): string => mkdtempSync(join(tmpdir(), 'jarvis-stranger-'))
const fresh = () => {
  const dir = empty()
  const form = { name: 'Tester', projectsRoot: join(dir, 'projects'), mapDir: join(dir, 'map'), activeHours: [8, 23] as [number, number], voice: '' }
  assert.deepEqual(saveProfile(dir, newProfile(dir, form, dir)), [])
  return { dir, profile: loadProfile(dir)! }
}

test('the morning brief is off, so nothing is due or missed', () => {
  const brief = { ...DEFAULT_BRIEF, ...fresh().profile.brief }
  assert.equal(brief.enabled, false)
  assert.equal(dueBrief(now, brief, null), null)
  assert.equal(missedBrief(now, brief, null), null)
})

test('optional features that are not set up are n/a with the reason and how, or simply absent', async () => {
  const { dir, profile } = fresh()
  const health = await healthPack(undefined, { now, timeZone: 'UTC' })
  assert.match(health, /n\/a \(GARMIN-NOT-CONNECTED\): Garmin is not set up\./)
  assert.doesNotMatch(health, /Tell the user/)
  assert.match(await quotes(['AAPL'], {}), /^n\/a: no Finnhub key is saved; add it in Settings, Connectors/)
  const news = await researchNews({ query: 'x', symbol: 'AB' }, { now, google: async () => [], finnhub: async () => assert.fail('no key, no call') })
  assert.match(news, /Finnhub:\nn\/a: no Finnhub key is saved; add it in Settings, Connectors/)
  assert.match(lastArchiveText(archiveDir(dir)), /^n\/a: no archive run yet\..*Settings, Connectors/)
  assert.equal(profile.discord, undefined)
  assert.equal(profile.vaults?.length ?? 0, 0)
  assert.equal(profile.voice, '')
})

test('both default models are on every plan, and an unavailable one is named', async () => {
  const { profile } = fresh()
  assert.deepEqual([profile.directorModel, profile.leadModel], ['sonnet', 'sonnet'])
  const { refused } = await checkModels([profile.directorModel], async () => ({ code: 1, out: '', err: 'the model is not available on your plan' }))
  assert.match(refused[0], /other than Sonnet.*pick another.*not available on your plan/)
})

test('the guided brief setup never leaves a chosen time silently dead', () => {
  const guide = readFileSync('director/brief-setup.md', 'utf8')
  assert.match(guide, /\{\{name\}\}/)
  assert.match(guide, /pick a time and the schedule is off, ask whether to turn the brief on/)
  assert.match(guide, /Only on a yes, set `enabled` true with `brief_schedule`/)
  assert.match(guide, /If they say no, .*only run when they ask/)
})

test('defaults, the starter map and first-run text name nobody’s own paths, mail or business vault', () => {
  const files = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
  const texts = [
    ...files('map.example'),
    'director/prompt.md', 'src/renderer/src/main.tsx', 'src/renderer/src/SetupSteps.tsx', 'src/renderer/src/Vaults.tsx'
  ].map((f) => [f, readFileSync(f, 'utf8')])
  const defaults = JSON.stringify({ ...fresh().profile, projectsRoot: '', mapDir: '' })
  for (const [name, text] of [...texts, ['new profile', defaults]]) {
    assert.doesNotMatch(text, /[A-Za-z]:\\+Users\\+\w/, name)
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, name)
    assert.doesNotMatch(text, /business vault/i, name)
  }
})
