import { test } from 'node:test'
import assert from 'node:assert/strict'
import { micMutedLabel, phoneLabel, voiceModeLabel, waitingRepliesLabel } from '../src/renderer/src/cornerLabels.ts'
import { modeText } from '../src/shared/voiceMode.ts'

test('every live voice mode reads as plain "Replies: ..."', () => {
  assert.equal(voiceModeLabel(modeText({ auto: true, front: 'sonnet', director: 'fable' })!).text, 'Replies: quick voice (sonnet) + Director (fable)')
  assert.equal(voiceModeLabel(modeText({ auto: true, front: '', director: 'fable' })!).text, 'Replies: quick voice + Director (fable)')
  assert.equal(voiceModeLabel(modeText({ auto: true, front: 'sonnet', director: null })!).text, 'Replies: quick voice (sonnet); Director starting')
  assert.equal(voiceModeLabel(modeText({ auto: true, front: null, director: 'fable' })!).text, 'Replies: Director (fable) only')
  assert.equal(voiceModeLabel(modeText({ auto: false, front: null, director: 'fable' })!).text, 'Replies: Director (fable) only')
  assert.equal(voiceModeLabel(modeText({ auto: false, front: null, director: '' })!).text, 'Replies: Director (model n/a) only')
  assert.ok(voiceModeLabel('Auto: front voice sonnet + Director fable').title.length > 20)
})

test('an unknown mode text passes through', () => {
  assert.equal(voiceModeLabel('Something else').text, 'Something else')
})

test('the phone link says what is linked and what it allows', () => {
  assert.equal(phoneLabel('connected').text, 'Phone app linked')
  assert.equal(phoneLabel('connecting').text, 'Linking phone app…')
  assert.equal(phoneLabel('lost').text, 'Phone app link lost: tap to relink')
  assert.match(phoneLabel('connected').title, /talk to Jarvis/)
  assert.equal(phoneLabel('weird').text, 'weird')
})

test('waiting replies and mic muted', () => {
  assert.equal(waitingRepliesLabel(1, false).text, '1 reply waiting to be spoken · say “next”')
  assert.equal(waitingRepliesLabel(3, true).text, '3 replies waiting to be spoken · say “next”')
  assert.match(waitingRepliesLabel(3, true).title, /waiting for your answer/)
  assert.equal(micMutedLabel.text, 'Mic muted')
})
