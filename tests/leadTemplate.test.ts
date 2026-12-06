import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The three token-saving rules every lead is started with.
const lead = readFileSync(join(import.meta.dirname, '..', 'director', 'lead.md'), 'utf8')

test('a lead reviews once per batch of commits, not once per task', () => {
  assert.match(lead, /one review pass over the whole batch of commits, not one per task/i)
})

test('a lead runs targeted tests while building and the full checks once at the end', () => {
  assert.match(lead, /targeted tests/i)
  assert.match(lead, /full check suite once, at the end/i)
})

test('a lead looks in the browser once, at the end, at new screens only', () => {
  assert.match(lead, /one pass at the end, and only at new screens/i)
})

// From the 27 Nov token debrief.
test('a lead waiting on helpers ends its turn once with one line, with no waiting turns', () => {
  assert.match(lead, /end your turn once with one line/i)
  assert.match(lead, /no further turns to say you are still waiting/i)
})

test('a lead prefers one helper per task unless the goal says otherwise', () => {
  assert.match(lead, /one helper per task unless the goal says otherwise/i)
})

// 30 Nov: reuse before building. Looking only; never for bug fixes or small edits.
test('a lead looks on GitHub first before building something new, and reports licence and reuse', () => {
  assert.match(lead, /look on GitHub first for open-source code and good references/i)
  assert.match(lead, /each find with its licence and what could be reused/i)
  assert.match(lead, /Looking and reporting only: installing, cloning or copying code keeps its usual checks/i)
  assert.match(lead, /Skip this for bug fixes and small edits/i)
})

// The daily review counts these.
test('a lead writes damage or a broken thing under an Incident heading', () => {
  assert.match(lead, /damaged or broke something.*`## Incident`/i)
})

test('the Director puts the GitHub-first line in research and build goals only', () => {
  const director = readFileSync(join(import.meta.dirname, '..', 'director', 'prompt.md'), 'utf8')
  assert.match(director, /goal to research, or to design or build something new, says "Look on GitHub first/i)
  assert.match(director, /Leave it out of bug fixes and small edits/i)
})
