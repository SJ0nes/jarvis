import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createListener, createVoices, speakSapi as speak, speakable, whisperPython } from '../src/main/voice.ts'

test('replies are cleaned up before they are read aloud', () => {
  assert.equal(speakable('**Done.** See [the plan](https://x.y/z) and run `npm test`.\n```\ncode\n```'), 'Done. See the plan and run npm test.')
  assert.equal(speakable('Open https://example.com now'), 'Open a link now')
})

test('a Windows voice renders a reply to a WAV file', async () => {
  const wav = await speak('Jarvis test.')
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.ok(wav.length > 10_000)
})

test('speech round trip: a rendered sentence comes back as text from local Whisper', { timeout: 180_000 }, async (t) => {
  const repo = join(import.meta.dirname, '..')
  const py = whisperPython(repo)
  if (!py) return t.skip('voice venv not set up')
  const listener = createListener(repo, py)
  try {
    const text = await listener.transcribe(await speak('Start a lead for the scratch project.'))
    assert.match(text.toLowerCase(), /start a lead for the scratch project/)
  } finally {
    listener.stop()
  }
})

test('a local Kokoro voice renders a reply that Whisper reads back', { timeout: 180_000 }, async (t) => {
  const repo = join(import.meta.dirname, '..')
  const py = whisperPython(repo)
  const voices = createVoices(repo, py)
  if (!voices.list().find((v) => v.id === 'kokoro:bm_george')?.ready) return t.skip('Kokoro not set up')
  const listener = createListener(repo, py)
  try {
    const wav = await voices.speak('All projects are on track.', 'kokoro:bm_george')
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.match((await listener.transcribe(wav)).toLowerCase(), /all projects are on track/)
  } finally {
    voices.stop()
    listener.stop()
  }
})
