// The front voice speaks as one Jarvis: nothing it reads or says names the Director or talks of passing things on.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writePrompts, type Profile } from '../src/main/profile.ts'
import { directorReplyLines } from '../src/main/frontPlanView.ts'
import { approvalWording, batchWording } from '../src/main/inboxText.ts'

const NAMED = /\bdirector\b/i
const PASSING = /\b(passed|handed|sent) (it |that |something |this )?(to|on|over)\b|\bhas (it|the request)\b|will answer|\bgoes to\b|\bhand(s|ed)? .{0,40}\bon\b/i

test('the rendered front prompt never names the Director or talks of passing things on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'front-wording-'))
  try {
    const repo = fileURLToPath(new URL('..', import.meta.url))
    const front = readFileSync(writePrompts(repo, dir, { name: 'Alex', projectsRoot: dir } as Profile).front, 'utf8')
    const never = front.split('\n').find((l) => l.startsWith('- Never talk of other models, hand-overs or passing things on')) ?? ''
    assert.ok(never.includes('tool output or a message'), 'the rule against hand-over talk')
    const rest = front.replace(never, '').replaceAll('hand_to_director', 'TOOL')
    assert.doesNotMatch(rest, NAMED)
    assert.doesNotMatch(rest, PASSING)
    assert.match(front, /"I'm on it" only after `hand_to_director` has returned/)
    assert.match(front, /never claim a call you did not make/)
    assert.match(front, /never say something is done before it is/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('code-made wording that reaches the user does not name the Director', () => {
  const o = { project: 'Shop', folder: null, note: 'routine' }
  const made = [approvalWording({ ...o, what: 'x', category: null }).detail, batchWording({ ...o, count: 2 }).detail, directorReplyLines([{ at: 0, text: 'ok' }])]
  for (const s of made) assert.doesNotMatch(s, NAMED)
})

// A source scan, so a new returned, noted, summarised or described string that names the Director is caught.
test('no returned or shown string in the front voice sources names the Director', () => {
  const shown = /(^\s*(?=['"`])|\breturn\b|\bnote:|\bsummary:|\bdetail:|\bdescription:|planHold\.reason =|sendAs\(FRONT_ID|lines\.push\().*['"`].*\bDirector\b/
  const found: string[] = []
  for (const file of ['core', 'director', 'inboxText', 'frontPlanView', 'breakdown']) {
    readFileSync(new URL(`../src/main/${file}.ts`, import.meta.url), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\/\*|\*)/.test(line)) return
      // The bare 'Director' is the asker's identifier on inbox items, and 'Jarvis Director' the session's name.
      if (shown.test(line.replace(/'(Jarvis )?Director'/g, ''))) found.push(`${file}.ts:${i + 1}`)
    })
  }
  assert.deepEqual(found, [])
})
