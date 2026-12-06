import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readBrief } from '../src/shared/briefView.ts'

const SAMPLE = [
  'Leading words before any heading.',
  '',
  '## Summary',
  'The book rose a little. **Chips** led.',
  '',
  '## Holdings',
  '### NVDA · NVIDIA Corp',
  '- Move: +2.4% (last session)',
  '- News: Results beat, per Reuters.',
  '- Chart: Above the 50-day.',
  '- Jarvis expects: a pause',
  '- Saved range: n/a (no range saved)',
  '- Confidence: High',
  '- Sources: Reuters',
  '',
  '### TSLA · Tesla',
  '- Move: -1.2% (today so far)',
  '- News: n/a (nothing found)',
  '',
  '## Markets',
  '| Index | Move |',
  '| --- | ---: |',
  '| SPY | +0.4% |',
  '| QQQ | +0.7% |',
  '',
  '## Dates to watch',
  '- Fed meeting Wednesday',
  '- CPI Friday',
  '',
  'Record of past calls: none yet.'
].join('\n')

test('splits sections, with a leading untitled one', () => {
  const doc = readBrief(SAMPLE)
  assert.deepEqual(doc.sections.map((s) => s.title), ['', 'Summary', 'Holdings', 'Markets', 'Dates to watch'])
  assert.deepEqual(doc.sections[0].blocks, [{ kind: 'paragraph', text: 'Leading words before any heading.' }])
  assert.deepEqual(doc.sections[1].blocks, [{ kind: 'paragraph', text: 'The book rose a little. **Chips** led.' }])
})

test('reads name blocks with fields in order, confidence and move', () => {
  const [nvda, tsla] = readBrief(SAMPLE).sections[2].blocks
  assert.equal(nvda.kind, 'name')
  if (nvda.kind !== 'name' || tsla.kind !== 'name') return
  assert.equal(nvda.ticker, 'NVDA')
  assert.equal(nvda.name, 'NVIDIA Corp')
  assert.deepEqual(nvda.fields.map((f) => f[0]), ['Move', 'News', 'Chart', 'Jarvis expects', 'Saved range', 'Confidence', 'Sources'])
  assert.deepEqual(nvda.fields[4], ['Saved range', 'n/a (no range saved)'])
  assert.equal(nvda.move, 2.4)
  assert.equal(nvda.confidence, 'high')
  assert.equal(tsla.move, -1.2)
  assert.equal(tsla.confidence, null)
})

test('a move that is n/a gives null', () => {
  const doc = readBrief('## Holdings\n### ABC · Abc Ltd\n- Move: n/a (no price)\n- Confidence: sure')
  const b = doc.sections[0].blocks[0]
  assert.equal(b.kind, 'name')
  if (b.kind === 'name') {
    assert.equal(b.move, null)
    assert.equal(b.confidence, null)
  }
})

test('reads pipe tables', () => {
  const t = readBrief(SAMPLE).sections[3].blocks[0]
  assert.deepEqual(t, { kind: 'table', header: ['Index', 'Move'], rows: [['SPY', '+0.4%'], ['QQQ', '+0.7%']] })
})

test('lists and the trailing record paragraph', () => {
  const blocks = readBrief(SAMPLE).sections[4].blocks
  assert.deepEqual(blocks[0], { kind: 'list', items: ['Fed meeting Wednesday', 'CPI Friday'] })
  assert.deepEqual(blocks[1], { kind: 'paragraph', text: 'Record of past calls: none yet.' })
})

test('an old brief with no headings still renders', () => {
  const doc = readBrief('Holdings rose.\nSecond line.\n\n- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |')
  assert.equal(doc.sections.length, 1)
  assert.equal(doc.sections[0].title, '')
  assert.deepEqual(doc.sections[0].blocks.map((b) => b.kind), ['paragraph', 'list', 'table'])
})

test('empty text gives no sections', () => {
  assert.deepEqual(readBrief('  \n').sections, [])
})
