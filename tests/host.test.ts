import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { claudeArgs, createHost, sessionEnv } from '../src/main/host.ts'

// A stand-in for Claude Code: echoes each line it receives and exits on /exit.
const ECHO = `process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\r'))>=0){const l=b.slice(0,i).trim();b=b.slice(i+1);if(l==='/exit')process.exit(0);console.log('got:'+l)}});console.log('ready')`

const wait = async (cond: () => boolean, ms = 8000): Promise<void> => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

test('a session is started, typed into and ended with /exit', async () => {
  const exits: number[] = []
  const host = createHost({ jobs: false, onExit: (_id, code) => exits.push(code) })
  host.start({ id: 's1', name: 'Echo', cwd: process.cwd(), command: { file: process.execPath, args: ['-e', ECHO] } })
  await wait(() => host.output('s1').includes('ready'))
  const mark = host.mark('s1')
  assert.equal(await host.send('s1', 'hello\nthere', 50), true)
  await wait(() => host.since('s1', mark).includes('got:hello there'))
  await host.stop('s1', 5000)
  assert.equal(host.running('s1'), false)
  assert.deepEqual(exits, [0])
})

test('a second session with the same id is refused, and a stopped one takes no input', async () => {
  const host = createHost({ jobs: false })
  host.start({ id: 's2', name: 'Echo', cwd: process.cwd(), command: { file: process.execPath, args: ['-e', ECHO] } })
  assert.throws(() => host.start({ id: 's2', name: 'Echo', cwd: process.cwd(), command: { file: process.execPath, args: ['-e', ECHO] } }))
  await wait(() => host.output('s2').includes('ready'))
  await host.stop('s2', 5000)
  assert.equal(await host.send('s2', 'late'), false)
})

// A session that starts a child of its own, which reports the priority it runs at: the session's grandchild.
const PARENT = `require('node:child_process').spawn(process.execPath,['-e',"console.log('priority:'+require('node:os').getPriority()+';')"],{stdio:['ignore','inherit','inherit']});` + ECHO

async function grandchildPriority(id: string, lowPriority?: boolean): Promise<number> {
  const host = createHost({ jobs: false })
  host.start({ id, name: 'Parent', cwd: process.cwd(), command: { file: process.execPath, args: ['-e', PARENT] }, lowPriority })
  try {
    await wait(() => /priority:-?\d+;/.test(host.output(id)))
    return Number(/priority:(-?\d+);/.exec(host.output(id))![1])
  } finally {
    await host.stop(id, 5000)
  }
}

test('a low-priority session passes below-normal on to its grandchildren; another session does not', async (t) => {
  // The tests may themselves run below normal (as under a lead), which would hide the difference.
  const before = os.getPriority()
  os.setPriority(os.constants.priority.PRIORITY_NORMAL)
  t.after(() => os.setPriority(before))
  const normal = os.getPriority()
  assert.equal(await grandchildPriority('low', true), os.constants.priority.PRIORITY_BELOW_NORMAL)
  assert.equal(await grandchildPriority('plain'), normal)
})

test('the child-session marker never reaches a hosted session', () => {
  const env = sessionEnv({ PATH: 'x', CLAUDE_CODE_CHILD_SESSION: '1' })
  assert.equal(env.CLAUDE_CODE_CHILD_SESSION, undefined)
  assert.equal(env.PATH, 'x')
})

test('Claude Code arguments', () => {
  assert.deepEqual(claudeArgs({ model: 'fable', settingsFile: 'h.json' }), ['--model', 'fable', '--settings', 'h.json'])
  assert.deepEqual(claudeArgs({ model: 'haiku', effort: 'low', settingsFile: 'h.json' }), ['--model', 'haiku', '--settings', 'h.json', '--effort', 'low'])
  assert.deepEqual(claudeArgs({ model: 'fable', settingsFile: 'h.json', browser: true }), ['--model', 'fable', '--settings', 'h.json', '--chrome', '--allowedTools', 'mcp__claude-in-chrome__*'])
  assert.deepEqual(claudeArgs({ model: 'fable', settingsFile: 'h.json', browser: false }), ['--model', 'fable', '--settings', 'h.json'])
  assert.deepEqual(claudeArgs({ model: 'fable', settingsFile: 'h.json', strictMcp: true }), ['--model', 'fable', '--settings', 'h.json', '--strict-mcp-config'])
  assert.deepEqual(claudeArgs({ model: 'fable', settingsFile: 'h.json', pluginDir: 'p' }), ['--model', 'fable', '--settings', 'h.json', '--plugin-dir', 'p'])
  assert.deepEqual(claudeArgs({ model: 'fable', settingsFile: 'h.json', mcpConfig: 'm.json', remoteName: 'Jarvis' }), [
    '--model', 'fable', '--settings', 'h.json', '--mcp-config', 'm.json', '--remote-control', 'Jarvis'
  ])
})

test('onExit says whether Jarvis asked for the end, and gives the last output', async () => {
  const exits: { id: string; code: number; requested: boolean; tail: string }[] = []
  const host = createHost({ jobs: false, onExit: (id, code, why) => exits.push({ id, code, ...why }) })
  host.start({ id: 'die', name: 'Dies', cwd: process.cwd(), command: { file: process.execPath, args: ['-e', "console.log('boom: bad folder');process.exit(3)"] } })
  await wait(() => exits.length === 1)
  assert.equal(exits[0].requested, false)
  assert.equal(exits[0].code, 3)
  assert.match(exits[0].tail, /boom: bad folder/)
  host.start({ id: 'ask', name: 'Echo', cwd: process.cwd(), command: { file: process.execPath, args: ['-e', ECHO] } })
  await wait(() => host.output('ask').includes('ready'))
  await host.stop('ask', 5000)
  await wait(() => exits.length === 2)
  assert.equal(exits[1].requested, true)
  assert.ok(exits[1].tail.length <= 600)
})
