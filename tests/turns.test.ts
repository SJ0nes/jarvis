import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UNFINISHED } from '../src/renderer/src/turns.ts'
import { addProjectNote, gitState, readProjects } from '../src/main/projects.ts'

test('a turn cut off mid-sentence waits for the rest', () => {
  for (const t of ['But you can um', 'Can you check the', 'I want,', 'and…']) assert.ok(UNFINISHED.test(t), t)
  for (const t of ['Can you hear me?', 'continue with it', 'whats left on the to do list for that project', 'Hi Jarvis, how are you?'])
    assert.ok(!UNFINISHED.test(t), t)
})

test('progress says when the checkout is behind the remote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-git-'))
  const remote = join(dir, 'remote')
  const local = join(dir, 'local')
  const g = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8' })
  mkdirSync(remote)
  g(remote, 'init', '-q', '-b', 'main')
  g(remote, 'config', 'user.name', 'Test')
  g(remote, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(remote, 'HANDOFF.md'), 'old\n')
  g(remote, 'add', '.')
  g(remote, 'commit', '-qm', 'one')
  g(dir, 'clone', '-q', remote, local)
  writeFileSync(join(remote, 'HANDOFF.md'), 'new\n')
  g(remote, 'commit', '-qam', 'two')
  g(local, 'fetch', '-q')
  const s = gitState(local)
  assert.match(s, /on main/)
  assert.match(s, /1 commits behind origin\/main/)
  assert.equal(gitState(dir), '')
})

test('a project can be added to the map, never over an existing note or into a read-only vault', () => {
  const map = mkdtempSync(join(tmpdir(), 'jarvis-map-'))
  const proj = mkdtempSync(join(tmpdir(), 'jarvis-proj-'))
  assert.match(addProjectNote(map, { name: 'Recipes', folder: proj, what: 'Plans meals.' }), /^Added Recipes/)
  const [p] = readProjects(map)
  assert.equal(p.name, 'Recipes')
  assert.equal(p.folder, proj)
  assert.equal(p.blurb, 'Plans meals.')
  assert.match(addProjectNote(map, { name: 'Recipes', folder: proj, what: 'x' }), /already/)
  assert.match(readFileSync(p.note, 'utf8'), /Plans meals/)
  assert.match(addProjectNote(map, { name: 'Gone', folder: join(proj, 'nope'), what: 'x' }), /does not exist/)
  assert.match(addProjectNote(map, { name: 'a/b', folder: proj, what: 'x' }), /name/)
  assert.match(addProjectNote(join(map, 'inner'), { name: 'X', folder: proj, what: 'x' }, [{ path: map, access: 'read' }]), /read-only/)
})

test('the name is matched however Whisper spells it, and the first chunk is cut short', async () => {
  const { NAME, firstChunk } = await import('../src/renderer/src/turns.ts')
  for (const t of ['Jarvis, what is two plus two', 'JAVIS what time is it', 'ok jervis', 'Jarvus?']) assert.ok(NAME.test(t), t)
  assert.ok(!NAME.test('the jarvisian era'))
  assert.deepEqual(firstChunk(['Short one.', 'Next.']), ['Short one.', 'Next.'])
  const [a, b] = firstChunk(['Alex, the recipe app is live with shopping lists and the next thing to build is meal plans and the recap.'])
  assert.ok(a.length <= 70 && b.length > 0, `${a} | ${b}`)
})

test('classifyTurn drops noise and keeps real short answers', async () => {
  const { classifyTurn } = await import('../src/renderer/src/turns.ts')
  for (const t of ['', '  ', '...', '?!', '[cough]', '(laughs)', '*coughs*', '[BLANK_AUDIO]', '[Music]', '[ Silence ]', 'um', 'Uh...', 'hmm', 'Erm.', 'mm', 'um, uh, hmm', 'hmm hmm']) {
    assert.equal(classifyTurn(t).kind, 'noise', JSON.stringify(t))
  }
  for (const t of ['yes', 'No.', 'okay', 'ok', 'yeah', 'sure', 'thanks', 'right', 'next', 'hmm, let me think about the budget', '(laughs) that is funny']) {
    assert.equal(classifyTurn(t).kind, 'normal', t)
  }
})

test('classifyTurn spots a whole-utterance stop talking, not a longer sentence', async () => {
  const { classifyTurn } = await import('../src/renderer/src/turns.ts')
  for (const t of ['stop talking', 'Stop.', 'be quiet', 'Quiet', 'shush', 'Shut up', "that's enough", 'Jarvis, stop talking', 'stop talking, Jarvis', 'Jarvis please be quiet', 'stop talking please']) {
    assert.equal(classifyTurn(t).kind, 'stop-talking', t)
  }
  for (const t of ['stop talking about the budget and tell me the plan', 'please stop the build', 'stop listening', 'goodbye']) {
    assert.equal(classifyTurn(t).kind, 'normal', t)
  }
})

test('classifyTurn sends "ask the Director" turns up with the text kept', async () => {
  const { classifyTurn } = await import('../src/renderer/src/turns.ts')
  const text = 'Ask the Director whether the recipe app is ready to ship'
  assert.deepEqual(classifyTurn(text), { kind: 'director', text })
  for (const t of ['ask Director what is next', 'pass this to the Director', 'please let the Director answer that']) {
    assert.equal(classifyTurn(t).kind, 'director', t)
  }
  assert.equal(classifyTurn('what does the director do all day').kind, 'normal')
  assert.equal(classifyTurn('Jarvis, can you ask the Director about the release').kind, 'director')
  assert.equal(classifyTurn('Plan the release for Friday, ask the Director.').kind, 'director')
  // Mentioned in passing, it is not a hand-up: a cold Director costs plan usage.
  for (const t of ['should I ask the director?', "I'll ask the director later, first tell me the weather"]) {
    assert.equal(classifyTurn(t).kind, 'normal', t)
  }
})
