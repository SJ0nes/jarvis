// The shipped Director wording: what it must keep saying about moving projects on.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const prompt = readFileSync(new URL('../director/prompt.md', import.meta.url), 'utf8')
const section = prompt.split('## Keeping every project moving')[1]?.split('\n## ')[0] ?? ''

test('the Director hands out listed work and files one inbox item for a project waiting on the user', () => {
  for (const said of ['read_progress', 'Next, Left, Gaps, Not checked, found but not fixed', 'hand it out at once', 'Stop a lead only when', 'unless the fit check refuses it', 'one inbox item', 'what answer would restart it'])
    assert.ok(section.includes(said), said)
})

// From the 27 Nov token debrief.
test('the Director gives one job per task by default', () => {
  assert.match(prompt, /one job per task/i)
})

test('research is gathered by a cheap model and synthesised in one stronger pass', () => {
  assert.match(prompt, /cheap model gathers/i)
  assert.match(prompt, /one stronger pass/i)
})

test('an unsent goal restarts a lead only when nothing is running, after about 10 minutes', () => {
  const line = prompt.split('\n').find((l) => l.includes('"goal has not been sent"')) ?? ''
  for (const said of ['Stop hook', 'turn is still running', 'compaction is still under way', 'wait', 'about 10 minutes after it was queued', 'once', 'tell {{name}}'])
    assert.ok(line.includes(said), said)
})

test('estimates name the per-project ratio', () => {
  assert.match(prompt, /ratio for each project/i)
})

test('the Director keeps the to-do lists and the front voice only lists and adds', () => {
  const how = prompt.split('## How you work')[1]?.split('\n## ')[0] ?? ''
  for (const said of ['`todo_add`', '`user_asked` true only if {{name}} said to', '`todo_done`', 'Never start a "needs me" item']) assert.ok(how.includes(said), said)
  const front = readFileSync(new URL('../director/front.md', import.meta.url), 'utf8')
  for (const said of ['`todo_list`', '`todo_add`', '`user_asked` true', 'never your own ideas', 'hand_to_director']) assert.ok(front.split('\n').some((l) => l.includes('`todo_add`') && l.includes(said)), said)
})

test('the Director settles the run agreement before an unattended run, and saving starts nothing', () => {
  const line = prompt.split('\n').find((l) => l.includes('`run_save`')) ?? ''
  for (const said of ['Before an unattended run', '{{name}}', 'goal', 'limits', 'worthwhile', 'decisions', 'priority', 'read it back', 'only what they agreed', '`run_show`', 'does not start a run', 'tasks', 'estimates', 'dependencies', 'who approved', 'what needs {{name}}', '`run_forecast`', 'say its line', 'at least N hours needing nothing from them', 'about to leave', '`run_preleave`', 'say its first line', 'show the rest', 'let {{name}} choose', 'worthwhileness test', 'reason', 'benefit', 'finish test', '`serves`', 'kind', '20%', 'restyling', 're-review', 'unrequested docs', 'live money', 'a read-only vault', 'Tell {{name}} what you added']) assert.ok(line.includes(said), said)
  assert.doesNotMatch(prompt, /business vault/)
  assert.doesNotMatch(readFileSync(new URL('../src/main/director.ts', import.meta.url), 'utf8'), /business vault/)
})

test('the Director opens, marks and ends an unattended run, and no ping needs a reply', () => {
  const line = prompt.split('\n').find((l) => l.includes('`run_start`')) ?? ''
  for (const said of ['`run_task_done`', '`run_end`', '{{name}} leaves', 'each run task finishes', 'nothing worthwhile is left', 'is back', 'no reply is needed']) assert.ok(line.includes(said), said)
})

test('a debrief reads the daily review, applies none of its proposals and replaces the token debrief', () => {
  const debrief = prompt.split('asks how yesterday went')[1]?.split(/\n(?:- |\r?\n)/)[0] ?? ''
  for (const said of ['debrief', '`review`', "`kind: 'daily'`", "{{name}}'s to decide", 'apply none', "`kind: 'task'`"]) assert.ok(debrief.includes(said), said)
  assert.doesNotMatch(prompt, /token debrief|token_notes/)
})
