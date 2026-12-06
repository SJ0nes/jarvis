import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerAutoOffer, autoOfferDue, check, defaultProfile, loadProfile, render, saveProfile, seedMap, writePrompts, writeRules } from '../src/main/profile.ts'

const tmp = (): string => mkdtempSync(join(tmpdir(), 'jarvis-profile-'))

test('a first run has no profile, and an empty name is refused', () => {
  const dir = tmp()
  assert.equal(loadProfile(dir), null)
  assert.deepEqual(saveProfile(dir, defaultProfile(dir, 'C:/home')), ['a name of 1 to 40 characters'])
  assert.equal(existsSync(join(dir, 'profile.json')), false)
})

test('a saved profile loads back', () => {
  const dir = tmp()
  const p = { ...defaultProfile(dir, 'C:/home'), name: 'Alex' }
  assert.deepEqual(saveProfile(dir, p), [])
  assert.deepEqual(loadProfile(dir), p)
})

test('a Discord user ID must be 17 to 20 digits, and the setting survives a save and load', () => {
  const dir = tmp()
  const base = { ...defaultProfile(dir), name: 'Alex' }
  assert.deepEqual(check({ ...base, discord: { userId: '111111111111111111', enabled: true } }), [])
  assert.deepEqual(check({ ...base, discord: { enabled: false } }), [])
  for (const bad of ['', '1234', 'abcdefghijklmnopqr', '1111111111111111', '111111111111111111111', '11111111111111111 1']) {
    assert.deepEqual(check({ ...base, discord: { userId: bad } }), ['a Discord user ID of 17 to 20 digits'], bad)
  }
  const p = { ...base, discord: { userId: '222222222222222222', enabled: true } }
  assert.deepEqual(saveProfile(dir, p), [])
  assert.deepEqual(loadProfile(dir)?.discord, p.discord)
})

test('the archive symbols start empty, and a bad value never rejects the profile', () => {
  const dir = tmp()
  const base = { ...defaultProfile(dir), name: 'Alex' }
  assert.deepEqual(base.archiveSymbols, [])
  for (const v of [['ZZZ', 'BTC'], ['bad$'], 'ZZZ', 7]) assert.deepEqual(check({ ...base, archiveSymbols: v as string[] }), [])
})

test('the brief inputs start empty, and a bad value never rejects the profile', () => {
  const dir = tmp()
  const base = { ...defaultProfile(dir), name: 'Alex' }
  assert.deepEqual(base.briefInputs, [])
  for (const v of [[{ path: 'C:/data/bands.md' }], [null, { path: 7 }], 'bands.md', 7, null]) {
    const p = { ...base, briefInputs: v as never }
    assert.deepEqual(check(p), [])
    assert.deepEqual(saveProfile(dir, p), [])
    assert.deepEqual(loadProfile(dir)?.briefInputs, v)
  }
})

test('bad active hours and bad rule patterns are refused', () => {
  const dir = tmp()
  const base = { ...defaultProfile(dir), name: 'Alex' }
  assert.ok(check({ ...base, activeHours: [23, 8] }).length)
  assert.ok(check({ ...base, rules: [{ reason: 'x', pattern: '(', kind: 'command' }] }).length)
  assert.deepEqual(check({ ...base, directorModel: 'gpt-9' }), ['a Director model from the list'])
  assert.deepEqual(check({ ...base, leadModel: 'haiku' }), [])
})

test('prompts are rendered for the user, and rules and the map are written to the data folder', () => {
  const repo = tmp()
  const data = tmp()
  mkdirSync(join(repo, 'director'))
  writeFileSync(join(repo, 'director', 'prompt.md'), 'Address them as {{name}}. New projects go in {{ projectsRoot }}.')
  writeFileSync(join(repo, 'director', 'lead.md'), 'Ask {{name}}.')
  mkdirSync(join(repo, 'map.example', 'Projects'), { recursive: true })
  writeFileSync(join(repo, 'map.example', 'Projects', 'Example.md'), '---\nfolder: x\n---')
  const p = { ...defaultProfile(data, 'C:/home'), name: 'Alex', projectsRoot: 'D:/code', rules: [{ reason: 'the live shop', pattern: 'shop\\.db', kind: 'command' as const }] }
  const out = writePrompts(repo, data, p)
  assert.equal(readFileSync(out.director, 'utf8'), 'Address them as Alex. New projects go in D:/code.')
  const lead = readFileSync(out.lead, 'utf8')
  assert.ok(lead.startsWith('Ask Alex.'))
  assert.match(lead, /project map folder .* is read only for leads/)
  assert.ok(!readFileSync(out.director, 'utf8').includes('read only for leads'))
  const own = [
    { kind: 'readonly', leads: true, reason: `The project map ${p.mapDir}`, dir: p.mapDir, except: [] },
    { kind: 'readonly', leads: true, reason: `Jarvis's data folder ${data}`, dir: data, except: [] },
    { kind: 'readonly', reason: "Jarvis's rules.json", dir: join(data, 'rules.json'), except: [], mentionBlocks: true },
    { kind: 'readonly', reason: "Jarvis's approvals.json", dir: join(data, 'approvals.json'), except: [], mentionBlocks: true },
    { kind: 'readonly', reason: "Jarvis's session settings", dir: join(data, 'sessions'), except: [], mentionBlocks: true }
  ]
  assert.deepEqual(JSON.parse(readFileSync(writeRules(data, p), 'utf8')), [...p.rules, ...own])
  seedMap(repo, p)
  assert.ok(existsSync(join(p.mapDir, 'Projects', 'Example.md')))
  assert.equal(render('{{name}}', p), 'Alex')
})

test('the lead prompt carries the shell rules, without their class ids', () => {
  const repo = tmp()
  const data = tmp()
  mkdirSync(join(repo, 'director'))
  writeFileSync(join(repo, 'director', 'prompt.md'), 'Director.')
  writeFileSync(join(repo, 'director', 'lead.md'), 'Ask {{name}}.')
  writeFileSync(join(repo, 'director', 'shell-rules.md'), '## Shell rules\n\n- Never push. <!-- guard: push -->\n')
  const out = writePrompts(repo, data, { ...defaultProfile(data, 'C:/home'), name: 'Alex' })
  const lead = readFileSync(out.lead, 'utf8')
  assert.ok(lead.startsWith('Ask Alex.'))
  assert.match(lead, /## Shell rules\n\n- Never push\.\n$/)
  assert.ok(!lead.includes('guard:'))
})

test('read-only vaults go to the guard, with project folders inside them left out', () => {
  const dir = tmp()
  const p = { ...defaultProfile(dir), name: 'Alex', mapDir: join(dir, 'Notes', 'Jarvis'), vaults: [{ path: 'D:\\Notes', access: 'read' as const }, { path: join(dir, 'Notes'), access: 'write' as const }] }
  assert.deepEqual(check(p), [])
  const rules = JSON.parse(readFileSync(writeRules(dir, p, ['D:\\Notes\\Projects\\Demo', 'C:\\code\\other']), 'utf8'))
  assert.deepEqual(rules, [
    { kind: 'readonly', reason: 'The vault D:\\Notes', dir: 'D:\\Notes', except: ['D:\\Notes\\Projects\\Demo'] },
    { kind: 'readonly', leads: true, reason: `The project map ${p.mapDir}`, dir: p.mapDir, except: [] },
    { kind: 'readonly', leads: true, reason: `Jarvis's data folder ${dir}`, dir, except: [] },
    { kind: 'readonly', reason: "Jarvis's rules.json", dir: join(dir, 'rules.json'), except: [], mentionBlocks: true },
    { kind: 'readonly', reason: "Jarvis's approvals.json", dir: join(dir, 'approvals.json'), except: [], mentionBlocks: true },
    { kind: 'readonly', reason: "Jarvis's session settings", dir: join(dir, 'sessions'), except: [], mentionBlocks: true }
  ])
  assert.match(check({ ...p, mapDir: 'D:\\Notes\\Jarvis' }).join(), /outside the read-only vault/)
})

test('the Auto offer is due for an older profile on another model, and only until it is answered', () => {
  const dir = tmp()
  const old = { ...defaultProfile(dir, 'C:/home'), name: 'Pat', directorModel: 'fable' }
  assert.equal(autoOfferDue(old), true)
  assert.equal(autoOfferDue({ ...old, directorModel: 'auto' }), false)
  assert.equal(autoOfferDue({ ...old, autoOffered: true }), false)
  assert.equal(autoOfferDue(defaultProfile(dir, 'C:/home')), false)
})

test('answering the Auto offer stores the marker; only yes changes the model', () => {
  const dir = tmp()
  const old = { ...defaultProfile(dir, 'C:/home'), name: 'Pat', directorModel: 'fable' }
  const yes = answerAutoOffer(old, true)
  assert.deepEqual([yes.directorModel, yes.autoOffered, autoOfferDue(yes)], ['auto', true, false])
  const no = answerAutoOffer(old, false)
  assert.deepEqual([no.directorModel, no.autoOffered, autoOfferDue(no)], ['fable', true, false])
})

test('loading an older profile never writes the Auto marker, and the marker survives a save', () => {
  const dir = tmp()
  const file = join(dir, 'profile.json')
  writeFileSync(file, JSON.stringify({ ...defaultProfile(dir, 'C:/home'), name: 'Pat', directorModel: 'fable' }))
  const before = readFileSync(file, 'utf8')
  const p = loadProfile(dir)!
  assert.equal(autoOfferDue(p), true)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.deepEqual(saveProfile(dir, answerAutoOffer(p, false)), [])
  assert.equal(autoOfferDue(loadProfile(dir)!), false)
})
