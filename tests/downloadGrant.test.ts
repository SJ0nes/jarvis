import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { downloadOffer } from '../hooks/guard.mjs'
import { cleanOffer, offerForBatch, offerReason, offerWording } from '../src/main/downloadGrant.ts'

const [A, B, C] = ['a1', 'a2', 'a3'].map((v) => `https://media.example/watch?v=${v}`)
const GOAL = `Pull the clips from ${A}, ${B} and ${C}.`
const cmd = (u: string) => `python watch.py "${u}"`
const store = (list: Record<string, { tool?: string; input?: unknown }>) => (k: string) => list[k] ?? null
const bash = (command: string) => ({ tool: 'Bash', input: { command } })

test('an offer comes from the guard for the recorded Bash commands, and carries the program and every link', () => {
  const known = store({ k1: bash(cmd(A)), k2: bash(cmd(B)), k3: bash(cmd(C)) })
  const o = offerForBatch(['k1', 'k2', 'k3'], known, GOAL, downloadOffer)
  assert.deepEqual(o, { prefix: ['python', 'watch.py'], urls: [A, B, C] })
  const words = offerWording(o!)
  for (const u of [A, B, C]) assert.ok(words.includes(u))
  assert.match(words, /python watch\.py/)
  assert.match(words, /until its current goal ends/)
  assert.match(words, /--name number/)
  assert.ok(offerReason(o!, 3).length <= 200)
})

test('no offer: a link outside the goal, mixed programs, a non-Bash key, an unknown key, no guard function', () => {
  const known = store({ k1: bash(cmd(A)), k2: bash(cmd(B)), out: bash(cmd('https://media.example/watch?v=zz')), other: bash(`node watch.js "${C}"`), edit: { tool: 'Edit', input: { command: cmd(C) } } })
  assert.equal(offerForBatch(['k1', 'out'], known, GOAL, downloadOffer), null)
  assert.equal(offerForBatch(['k1', 'other'], known, GOAL, downloadOffer), null)
  assert.equal(offerForBatch(['k1', 'edit'], known, GOAL, downloadOffer), null)
  assert.equal(offerForBatch(['k1', 'nope'], known, GOAL, downloadOffer), null)
  assert.equal(offerForBatch(['k1', 'k2'], known, GOAL, undefined), null)
  assert.equal(offerForBatch([], known, GOAL, downloadOffer), null)
  assert.equal(offerForBatch(['k1', 'k2'], known, GOAL, () => { throw new Error('x') }), null)
})

test('cleanOffer turns away a malformed answer', () => {
  assert.equal(cleanOffer(null), null)
  assert.equal(cleanOffer({ prefix: [], urls: [A] }), null)
  assert.equal(cleanOffer({ prefix: ['python'], urls: [1] }), null)
  assert.deepEqual(cleanOffer({ prefix: ['python'], urls: [A], extra: 1 }), { prefix: ['python'], urls: [A] })
})
