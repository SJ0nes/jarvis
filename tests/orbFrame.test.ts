import { test } from 'node:test'
import assert from 'node:assert/strict'
import { easeFactor, SETTLE_MS, shouldDraw } from '../src/renderer/src/orbFrame.ts'

// How many frames get drawn over one second of a display running at `hz`.
const drawn = (hz: number, mode: string, sinceChange: number): number => {
  let last = 0
  let n = 0
  for (let i = 1; i <= hz; i++) {
    const now = (i * 1000) / hz
    if (!shouldDraw(mode, now - last, sinceChange)) continue
    last = now
    n++
  }
  return n
}

test('a settled quiet orb draws at about 30 fps', () => {
  for (const mode of ['off', 'idle']) {
    assert.equal(drawn(60, mode, SETTLE_MS), 30)
    for (const hz of [120, 144, 165, 240]) {
      const n = drawn(hz, mode, SETTLE_MS)
      assert.ok(n >= 27 && n <= 34, `${hz} Hz drew ${n}`)
    }
  }
})

test('active modes and a fresh mode change draw every frame', () => {
  for (const mode of ['starting', 'listening', 'hearing', 'thinking', 'speaking']) assert.equal(drawn(144, mode, SETTLE_MS), 144)
  assert.equal(drawn(144, 'idle', 0), 144)
})

test('easing covers the same ground in the same time at either rate', () => {
  const left = (fps: number): number => {
    let rest = 1
    for (let i = 0; i < fps; i++) rest *= 1 - easeFactor(0.06, 1000 / fps)
    return rest
  }
  assert.ok(Math.abs(left(30) - left(60)) < 1e-9)
  assert.ok(Math.abs(left(144) - left(60)) < 1e-9)
  assert.ok(Math.abs(easeFactor(0.06, 1000 / 60) - 0.06) < 1e-9)
})
