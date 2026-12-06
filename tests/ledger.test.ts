import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLedger, parseLines, type FileState, type Row } from '../src/main/ledger.ts'

const fresh = (): FileState => ({ off: 0, seq: 0, recent: {} })
const NOW = Date.now()
const iso = (agoMs: number): string => new Date(NOW - agoMs).toISOString()
const asst = (id: string, ago: number, content: unknown[], usage: Record<string, number>, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'assistant', uuid: `u-${id}-${ago}`, timestamp: iso(ago), sessionId: 'sess1234xx', cwd: 'C:\\x', message: { id, model: 'claude-sonnet-5-5', usage, content }, ...extra })
const user = (uuid: string, ago: number, content: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'user', uuid, timestamp: iso(ago), sessionId: 'sess1234xx', cwd: 'C:\\x', message: { role: 'user', content }, ...extra })
const U = (i: number, cw: number, cr: number, o: number): Record<string, number> => ({ input_tokens: i, cache_creation_input_tokens: cw, cache_read_input_tokens: cr, output_tokens: o })

test('a streamed message written on several lines counts once, with its last usage and all its tool calls', () => {
  const text = [
    asst('msg_aaaaaaaaaaaaaaaaaaaa', 5000, [{ type: 'thinking' }], U(2, 100, 900, 10)),
    asst('msg_aaaaaaaaaaaaaaaaaaaa', 4990, [{ type: 'tool_use' }], U(2, 100, 900, 40)),
    asst('msg_aaaaaaaaaaaaaaaaaaaa', 4980, [{ type: 'tool_use' }, { type: 'text' }], U(2, 100, 900, 55)),
    asst('msg_bbbbbbbbbbbbbbbbbbbb', 3000, [{ type: 'text' }], U(1, 0, 1200, 7))
  ].join('\n')
  const rows = parseLines(text, { src: 'director', k: 'director' }, fresh(), NOW) as Row[]
  assert.equal(rows.length, 2)
  const a = rows.find((r) => r.id.startsWith('aaaa') || r.id.endsWith('aaaaaaaaaaaa'))!
  assert.deepEqual([a.i, a.cw, a.cr, a.o, a.tc], [2, 100, 900, 55, 2])
  assert.equal(a.m, 'claude-sonnet-5-5')
})

test('a message split across two reads keeps its tool-call total', () => {
  const st = fresh()
  const meta = { src: 'director', k: 'director' as const }
  parseLines(asst('msg_cccccccccccccccccccc', 100, [{ type: 'tool_use' }], U(1, 0, 0, 5)), meta, st, NOW)
  const second = parseLines(asst('msg_cccccccccccccccccccc', 90, [{ type: 'tool_use' }], U(1, 0, 0, 9)), meta, st, NOW) as Row[]
  assert.equal(second[0].tc, 2)
  assert.equal(second[0].o, 9)
})

test('bad lines, synthetic messages and entries without usage are skipped', () => {
  const text = ['{not json', '', '[1,2]', 'null', asst('msg_s', 1, [], U(0, 0, 0, 0), {}).replace('claude-sonnet-5-5', '<synthetic>'), JSON.stringify({ type: 'assistant', message: { id: 'x', model: 'm' } }), asst('msg_ok1234567890', 1, [], U(3, 0, 0, 4))].join('\n')
  const rows = parseLines(text, { src: 'lead:shop', k: 'lead' }, fresh(), NOW) as Row[]
  assert.equal(rows.length, 1)
  assert.equal(rows[0].i + rows[0].o, 7)
})

test('turns: a typed prompt or event opens one, a tool result does not, and only its length is kept', () => {
  const text = [
    user('aaaa1111-x', 9000, 'hello there Jarvis'),
    asst('msg_t1_1234567890', 8000, [{ type: 'tool_use' }], U(1, 0, 0, 5)),
    user('bbbb2222-x', 7900, [{ type: 'tool_result', content: 'big output' }]),
    asst('msg_t1b_123456789', 7000, [{ type: 'text' }], U(1, 0, 0, 5)),
    user('cccc3333-x', 6000, [{ type: 'text', text: '[Event] lead finished' }]),
    asst('msg_t2_1234567890', 5000, [{ type: 'text' }], U(1, 0, 0, 5))
  ].join('\n')
  const out = parseLines(text, { src: 'director', k: 'director' }, fresh(), NOW)
  const prompts = out.filter((x) => 'p' in x)
  const rows = out.filter((x) => !('p' in x)) as Row[]
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts.map((p) => ('p' in p ? [p.ch, p.ev] : null)), [[18, false], [21, true]])
  assert.deepEqual(rows.map((r) => r.tn), ['aaaa1111', 'aaaa1111', 'cccc3333'])
  assert.ok(!JSON.stringify(out).includes('hello there'), 'no message text is kept')
})

test('sidechain entries and sub-agent files read as sub-agent use', () => {
  const side = asst('msg_side123456789', 10, [], U(1, 2, 3, 4), { isSidechain: true })
  const r1 = parseLines(side, { src: 'lead:shop', k: 'lead' }, fresh(), NOW) as Row[]
  assert.equal(r1[0].k, 'sub')
  const r2 = parseLines(asst('msg_sub2123456789', 10, [], U(1, 2, 3, 4)), { src: 'lead:shop', k: 'sub', ag: 'agent-9' }, fresh(), NOW) as Row[]
  assert.deepEqual([r2[0].k, r2[0].ag, r2[0].tn], ['sub', 'agent-9', undefined])
})

function setup(): { dir: string; claude: string; proj: string } {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-ledger-'))
  const claude = join(root, 'claude')
  const proj = join(claude, 'projects', 'C--p1')
  mkdirSync(proj, { recursive: true })
  return { dir: join(root, 'data'), claude, proj }
}

test('refresh reads transcripts incrementally, keeps offsets across restarts and holds back a half-written line', () => {
  const { dir, claude, proj } = setup()
  const file = join(proj, 'sess1234xx.jsonl')
  writeFileSync(file, [user('aaaa1111-x', 3000, 'hi'), asst('msg_i1_1234567890', 2000, [], U(1, 10, 100, 20))].join('\n') + '\n')
  const opts = { dir, claudeDir: claude, registry: () => [{ file, src: 'director', k: 'director' as const }] }
  const l = createLedger(opts)
  assert.equal(l.refresh(), 2)
  assert.equal(l.refresh(), 0, 'nothing new')
  const half = asst('msg_i2_1234567890', 1000, [], U(1, 0, 0, 3))
  appendFileSync(file, half.slice(0, 40))
  assert.equal(l.refresh(), 0, 'a half line waits')
  appendFileSync(file, half.slice(40) + '\n')
  assert.equal(l.refresh(), 1)
  assert.equal(l.data().rows.length, 2)
  // A restart does not re-add or double count.
  const l2 = createLedger(opts)
  assert.equal(l2.data().rows.length, 2)
  assert.equal(l2.refresh(), 0)
  assert.equal(l2.data().prompts.length, 1)
})

test('sub-agent transcripts follow their lead; folders under the data dir label helper sessions; other sessions are ignored', () => {
  const { dir, claude, proj } = setup()
  const lead = join(proj, 'leadsess1.jsonl')
  writeFileSync(lead, asst('msg_l1xxxxxxxxxxxx', 900, [], U(1, 0, 0, 10)) + '\n')
  mkdirSync(join(proj, 'leadsess1', 'subagents'), { recursive: true })
  writeFileSync(join(proj, 'leadsess1', 'subagents', 'agent-ab12.jsonl'), asst('msg_a1xxxxxxxxxxxx', 800, [], U(1, 0, 0, 30), { isSidechain: true }) + '\n')
  const other = (cwd: string, id: string): string => JSON.stringify({ type: 'assistant', timestamp: iso(500), sessionId: 's', cwd, message: { id, model: 'claude-haiku-5-5', usage: U(1, 0, 0, 2), content: [] } }) + '\n'
  const proj2 = join(claude, 'projects', 'C--p2')
  mkdirSync(proj2)
  writeFileSync(join(proj2, 'watch.jsonl'), other(join(dir, 'postwatch'), 'msg_w1xxxxxxxxxxxx'))
  writeFileSync(join(proj2, 'brief.jsonl'), other(join(dir, 'brief'), 'msg_b1xxxxxxxxxxxx'))
  writeFileSync(join(proj2, 'mine.jsonl'), other('D:\\elsewhere\\project', 'msg_m1xxxxxxxxxxxx'))
  const l = createLedger({
    dir, claudeDir: claude,
    registry: () => [{ file: lead, src: 'lead:shop', k: 'lead' }],
    cwdRules: [{ prefix: join(dir, 'brief'), src: 'brief', k: 'brief' }, { prefix: dir, src: 'helper:{sub}', k: 'helper' }]
  })
  l.refresh()
  const by = Object.fromEntries(l.data().rows.map((r) => [r.id, `${r.src}|${r.k}|${r.ag ?? ''}`]))
  assert.equal(by['l1xxxxxxxxxxxx'], 'lead:shop|lead|')
  assert.equal(by['a1xxxxxxxxxxxx'], 'lead:shop|sub|agent-ab12')
  assert.equal(by['w1xxxxxxxxxxxx'], 'helper:postwatch|helper|')
  assert.equal(by['b1xxxxxxxxxxxx'], 'brief|brief|')
  assert.equal(by['m1xxxxxxxxxxxx'], undefined, 'a session Jarvis did not start is not counted')
})

test('the ledger is capped: past the size the file rotates, and the oldest rows go after two rotations', () => {
  const { dir, claude, proj } = setup()
  const file = join(proj, 'cap.jsonl')
  writeFileSync(file, '')
  const l = createLedger({ dir, claudeDir: claude, registry: () => [{ file, src: 'director', k: 'director' }], maxBytes: 600 })
  for (let n = 0; n < 14; n++) {
    appendFileSync(file, asst(`msg_cap${String(n).padStart(11, '0')}`, 1000 - n, [], U(1, 0, 0, 1)) + '\n')
    assert.equal(l.refresh(), 1)
  }
  assert.ok(existsSync(l.files.oldFile), 'rotated')
  // A new run reads only the two files on disk: the newest rows survive, the oldest are gone.
  const ids = createLedger({ dir, claudeDir: claude, registry: () => [] }).data().rows.map((r) => r.id)
  assert.ok(ids.length < 14 && ids.length >= 2, `kept ${ids.length}`)
  assert.ok(ids.includes('cap00000000013'))
  assert.ok(!ids.includes('cap00000000000'))
})

test('rows older than the retention are dropped on load', () => {
  const { dir, claude, proj } = setup()
  const file = join(proj, 'old.jsonl')
  writeFileSync(file, asst('msg_old1234567890', 3_600_000, [], U(1, 0, 0, 1)) + '\n')
  const l = createLedger({ dir, claudeDir: claude, registry: () => [{ file, src: 'director', k: 'director' }], retentionMs: 1_800_000 })
  l.refresh()
  assert.equal(l.data().rows.length, 0)
})

test('noteRun is remembered across restarts', () => {
  const { dir, claude } = setup()
  const l = createLedger({ dir, claudeDir: claude, registry: () => [] })
  l.noteRun('weekly', NOW - 1000, NOW)
  assert.deepEqual(createLedger({ dir, claudeDir: claude, registry: () => [] }).data().runs, [{ kind: 'weekly', start: NOW - 1000, end: NOW }])
})

test("a row counts the advisor's tokens apart from the call's own", () => {
  const text = readFileSync(new URL('./fixtures/advisor-transcript.jsonl', import.meta.url), 'utf8')
  const rows = parseLines(text, { src: 'lead:shop', k: 'lead' }, fresh(), NOW) as Row[]
  assert.deepEqual(rows.map((r) => [r.i, r.cw, r.cr, r.o, r.adv]), [[4, 2764, 166398, 492, 94323], [3, 100, 900, 50, 0]])
})
