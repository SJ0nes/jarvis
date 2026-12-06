import { test } from 'node:test'
import assert from 'node:assert/strict'
import { answerIn, createRemoteControl, sessionName } from '../src/main/remoteControl.ts'
import type { PaneStatus } from '../src/shared/types.ts'

// Output recorded from Claude Code 2.1.319. Spaces are cursor moves (ESC[1C).
const E = '\u001b'
const ACTIVE = `${E}[?25l${E}[38;2;78;186;101m${E}[4;41H/rc${E}[K${E}[m${E}[14;3H/remote-control${E}[1Cis${E}[1Cactive ${E}[38;2;153;153;153m· Continue here, on your phone, or at ${E}[15;3Hhttps://claude.ai/code/session_x`
const PANEL = `Remote Control${E}[1CThis${E}[1Csession${E}[1Cis${E}[1Cavailable in the Claude mobile app.     Disconnect${E}[1Cthis${E}[1Csession     Show QR code${E}[1C ❯ Continue  Enter to select · Esc to continue`
const DISCONNECTED = `${E}[38;2;153;153;153m\r\n  ⎿  ${E}[mRemote Control disconnected.${E}[K`
const UP = `${E}[A`

test('reads Claude Code answers through terminal codes', () => {
  assert.equal(answerIn(ACTIVE), 'active')
  assert.equal(answerIn(PANEL), 'panel')
  assert.equal(answerIn(DISCONNECTED), 'disconnected')
  // After Disconnect the panel text is still in the output: the later answer wins.
  assert.equal(answerIn(PANEL + DISCONNECTED), 'disconnected')
  assert.equal(answerIn(DISCONNECTED + ACTIVE), 'active')
  assert.equal(answerIn("Couldn't reconnect to your Remote Control session"), 'failed')
  assert.equal(answerIn('/remote-control Cynthia'), null)
  // A narrow pane cuts the panel's lines short.
  assert.equal(answerIn(`Remote Control${E}[1CThis session is available    Disconnect${E}[1Cth…    Show${E}[1CQR${E}[1Ccode   ❯ Continue`), 'panel')
})

test('session names are one clean line', () => {
  assert.equal(sessionName('  Cynthia\r\n x '), 'Cynthia x')
  assert.equal(sessionName('\x1b'), '')
})

/** A fake Claude pane: answers the typed keys the way the spike recorded. */
function fakePane(connected: boolean, status: PaneStatus = 'idle') {
  const state = { connected, status: status as PaneStatus | null, out: '', typed: [] as string[], panel: false, upCount: 0 }
  const deps = {
    write(_id: string, data: string) {
      if (state.status === null) return false
      state.typed.push(data)
      if (data === UP) state.upCount++
      if (data !== '\r') return true
      const line = state.typed.at(-2) ?? ''
      if (state.panel) {
        state.panel = false
        if (state.upCount === 2) {
          state.connected = false
          state.out += DISCONNECTED
        }
        state.upCount = 0
      } else if (line.startsWith('/remote-control ')) {
        if (state.connected) {
          state.panel = true
          state.out += PANEL
        } else {
          state.connected = true
          state.out += ACTIVE
        }
      }
      return true
    },
    mark: () => state.out.length,
    since: (_id: string, mark: number) => state.out.slice(mark),
    status: () => state.status
  }
  return { state, rc: createRemoteControl(deps, { keyGap: 1, poll: 5, busyWait: 100, answerWait: 200 }) }
}

test('a pane that is not connected connects with its name', async () => {
  const { state, rc } = fakePane(false)
  assert.equal(await rc.reconnect('p1', 'Cynthia'), 'active')
  assert.deepEqual(state.typed, ['/remote-control Cynthia', '\r'])
})

test('a stale connection is disconnected first, then connected again', async () => {
  const { state, rc } = fakePane(true)
  assert.equal(await rc.reconnect('p1', 'Cynthia'), 'active')
  assert.deepEqual(state.typed, ['/remote-control Cynthia', '\r', UP, UP, '\r', '/remote-control Cynthia', '\r'])
  assert.equal(state.connected, true)
})

test('a busy pane is never typed into', async () => {
  const { state, rc } = fakePane(false, 'working')
  assert.equal(await rc.reconnect('p1', 'Cynthia'), 'busy')
  assert.deepEqual(state.typed, [])
  const q = fakePane(false, 'needs')
  assert.equal(await q.rc.reconnect('p1', 'Cynthia'), 'busy')
  assert.deepEqual(q.state.typed, [])
})

test('a pane that goes idle is reconnected once its turn ends', async () => {
  const { state, rc } = fakePane(false, 'working')
  setTimeout(() => (state.status = 'done'), 30)
  assert.equal(await rc.reconnect('p1', 'Cynthia'), 'active')
})

test('no answer times out; a closed pane reports closed', async () => {
  const typed: string[] = []
  const silent = createRemoteControl({ write: (_id, d) => (typed.push(d), true), mark: () => 0, since: () => '', status: () => 'idle' }, { keyGap: 1, poll: 5, answerWait: 50 })
  assert.equal(await silent.reconnect('p1', 'Cynthia'), 'timeout')
  assert.equal(typed.at(-1), E, 'Esc closes anything left open')
  const { state, rc } = fakePane(false)
  state.status = null
  assert.equal(await rc.reconnect('p1', 'Cynthia'), 'closed')
})

test('two requests for one pane share one run', async () => {
  const { state, rc } = fakePane(true)
  const [a, b] = await Promise.all([rc.reconnect('p1', 'Cynthia'), rc.reconnect('p1', 'Cynthia')])
  assert.equal(a, 'active')
  assert.equal(b, 'active')
  assert.equal(state.typed.filter((k) => k === '\r').length, 3)
})
