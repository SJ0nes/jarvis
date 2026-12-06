import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { obsidianVaults } from '../src/main/profile.ts'
import { blurbOf, readProgress, readProjects } from '../src/main/projects.ts'

test('a note blurb is its first paragraph after the title', () => {
  assert.equal(blurbOf('# Recipe app\n\nPlans meals\nweekly.\n\n## Stack\nNext.js'), 'Plans meals weekly.')
  assert.equal(blurbOf(''), '')
})

test("Obsidian's vault list gives the vaults that still exist", () => {
  const appData = mkdtempSync(join(tmpdir(), 'jv-'))
  const real = mkdtempSync(join(tmpdir(), 'jv-vault-'))
  mkdirSync(join(appData, 'obsidian'))
  writeFileSync(join(appData, 'obsidian', 'obsidian.json'), JSON.stringify({ vaults: { a: { path: real }, b: { path: join(real, 'gone') } } }))
  assert.deepEqual(obsidianVaults(appData), [real])
  assert.deepEqual(obsidianVaults(join(appData, 'none')), [])
})

test('read_progress starts with the map note', () => {
  const map = mkdtempSync(join(tmpdir(), 'jv-map-'))
  const proj = mkdtempSync(join(tmpdir(), 'jv-proj-'))
  mkdirSync(join(map, 'Projects'))
  writeFileSync(join(map, 'Projects', 'Recipes.md'), `---\nfolder: '${proj}'\n---\n\n# Recipes\n\nPlans meals.\n\nBack to [[Project map]].\n`)
  const [p] = readProjects(map)
  assert.equal(p.blurb, 'Plans meals.')
  const out = readProgress(p)
  assert.match(out, /^Map note \(.*Recipes\.md\):\n# Recipes\n\nPlans meals\./)
  assert.match(out, /NO-PROGRESS-FILE/)
})
