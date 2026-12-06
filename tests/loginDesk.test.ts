import test from 'node:test'
import assert from 'node:assert/strict'
import type { LoginStatus } from '../src/main/claudeLogin.ts'
import { createLoginDesk, type LoginSnapshot } from '../src/main/loginDesk.ts'
import type { LoginView } from '../src/main/loginState.ts'

const URL_LINE = 'https://claude.ai/oauth/authorize?x=1'
const CODE = 'made-up-code-123'
const outView: LoginView = { loggedIn: false, expiresAt: null, msLeft: null, warn: null, na: null }
const inView: LoginView = { loggedIn: true, expiresAt: 5_000_000, msLeft: 4_000_000, warn: null, na: null }
const settle = (): Promise<void> => new Promise((r) => setImmediate(r))

function rig(o: { checks?: LoginView[]; write?: (t: string) => void; read?: () => string; termWrite?: (d: string) => void } = {}) {
  const sent: LoginSnapshot[] = []
  const written: string[] = []
  const typed: string[] = []
  const state = { view: outView, checks: 0, kills: 0, clip: '', confirmed: [] as number[] }
  let data: (d: string) => void = () => {}
  let exit: (e: { exitCode: number }) => void = () => {}
  const desk = createLoginDesk({
    view: () => state.view,
    check: async () => {
      state.view = o.checks?.[state.checks] ?? inView
      state.checks++
      return state.view
    },
    probe: async (): Promise<LoginStatus> => ({ loggedIn: true, expiresAt: null }),
    confirmed: () => void state.confirmed.push(state.checks),
    clipboard: {
      writeText: o.write ?? ((t) => { state.clip = t; written.push(t) }),
      readText: o.read ?? (() => state.clip)
    },
    send: (s) => sent.push(s),
    spawn: () => ({
      write: o.termWrite ?? ((d: string) => void typed.push(d)),
      kill: () => void state.kills++,
      onData: (l) => void (data = l),
      onExit: (l) => void (exit = l)
    })
  })
  return { desk, sent, written, typed, state, link: () => data(`Open ${URL_LINE} now\r\n`), exit: () => exit({ exitCode: 0 }) }
}

test('get gives the view and the run; run changes are pushed with the view', () => {
  const r = rig()
  assert.deepEqual(r.desk.get(), { view: outView, run: { step: 'idle', url: null, reason: null } })
  r.desk.start()
  r.link()
  assert.deepEqual(r.sent.map((s) => s.run.step), ['starting', 'link'])
  assert.deepEqual(r.sent[1], { view: outView, run: { step: 'link', url: URL_LINE, reason: null } })
})

test('a run that reaches done makes core check the login, and the new view is pushed', async () => {
  const r = rig()
  r.desk.start()
  r.link()
  assert.equal(r.state.checks, 0)
  r.exit()
  await settle()
  assert.equal(r.state.checks, 1)
  assert.deepEqual(r.sent.at(-1), { view: inView, run: { step: 'done', url: null, reason: null } })
})

test('done asks once more when the first check, perhaps an older probe, still says logged out', async () => {
  const r = rig({ checks: [outView, inView] })
  r.desk.start()
  r.exit()
  await settle()
  assert.equal(r.state.checks, 2)
  assert.equal(r.sent.at(-1)!.view.loggedIn, true)
})

test('only a sign-in that reaches done is confirmed to core, before the check', async () => {
  const cancelled = rig()
  cancelled.desk.start()
  cancelled.desk.cancel()
  cancelled.exit()
  await settle()
  assert.deepEqual(cancelled.state.confirmed, [])
  const r = rig()
  r.desk.start()
  r.exit()
  await settle()
  assert.deepEqual(r.state.confirmed, [0])
})

test('check asks core and answers with the snapshot', async () => {
  const r = rig()
  assert.deepEqual(await r.desk.check(), { view: inView, run: { step: 'idle', url: null, reason: null } })
  assert.equal(r.sent.at(-1)!.view.loggedIn, true)
})

test('changed pushes only when the view differs apart from the time left; push always sends', () => {
  const r = rig()
  r.desk.changed()
  r.desk.changed()
  assert.equal(r.sent.length, 1)
  r.state.view = inView
  r.desk.changed()
  r.state.view = { ...inView, msLeft: 3_000_000 }
  r.desk.changed()
  assert.equal(r.sent.length, 2)
  r.desk.push()
  assert.equal(r.sent.length, 3)
  assert.equal(r.sent[2].view.msLeft, 3_000_000)
})

test('the code goes to the terminal and nowhere else', () => {
  const r = rig()
  assert.equal(r.desk.submitCode(CODE), false)
  r.desk.start()
  r.link()
  assert.equal(r.desk.submitCode(42), false)
  assert.equal(r.desk.submitCode(CODE), true)
  assert.deepEqual(r.typed, [`${CODE}\r`])
  assert.ok(!JSON.stringify([r.sent, r.desk.get(), r.written]).includes(CODE))
})

test('a code that cannot be written is refused without repeating it', () => {
  const r = rig({ termWrite: (d) => { throw new Error(`cannot write ${d}`) } })
  r.desk.start()
  r.link()
  assert.equal(r.desk.submitCode(CODE), false)
  assert.ok(!JSON.stringify([r.sent, r.desk.get()]).includes(CODE))
})

test('copy link writes the link to the clipboard', async () => {
  const r = rig()
  await assert.rejects(r.desk.copyLink(), /no sign-in link/)
  r.desk.start()
  r.link()
  await r.desk.copyLink()
  assert.deepEqual(r.written, [URL_LINE])
})

test('copy link throws a fixed error when the clipboard refuses or does not take it', async () => {
  for (const o of [{ write: () => { throw new Error('secret detail') } }, { read: () => 'something else' }]) {
    const r = rig(o)
    r.desk.start()
    r.link()
    await assert.rejects(r.desk.copyLink(), { message: 'The link could not be copied.' })
  }
})

test('cancel kills a running login', () => {
  const r = rig()
  r.desk.start()
  r.desk.cancel()
  assert.equal(r.state.kills, 1)
  assert.equal(r.desk.get().run.step, 'idle')
})

test('a failing send or view never reaches the caller', () => {
  const desk = createLoginDesk({
    view: () => outView, check: async () => outView, probe: async () => ({ na: 'x' }), confirmed: () => {},
    clipboard: { writeText: () => {}, readText: () => '' },
    send: () => { throw new Error('window gone') },
    spawn: () => ({ write: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })
  })
  desk.start()
  desk.push()
  desk.changed()
  desk.cancel()
})
