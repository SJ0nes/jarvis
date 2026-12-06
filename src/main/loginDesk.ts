// What the desk window can do about the Claude login: read it, run a sign-in, copy its link. Pure over injected deps.
// The sign-in code goes to the run's submitCode and nowhere else: it is never logged, kept or put in an error.
import type { LoginStatus } from './claudeLogin.ts'
import { createLoginRun, type LoginRunDeps, type LoginState } from './loginRun.ts'
import type { LoginView } from './loginState.ts'

export interface LoginSnapshot {
  view: LoginView
  run: LoginState
}

export interface LoginDeskDeps {
  /** The login as core last knows it. */
  view: () => LoginView
  /** Has core probe the login now. */
  check: () => Promise<LoginView>
  probe: () => Promise<LoginStatus>
  /** Tells core a sign-in run here reached done. */
  confirmed: () => void
  clipboard: { writeText: (text: string) => void | Promise<void>; readText: () => string | Promise<string> }
  /** Sends a snapshot to the window. */
  send: (snapshot: LoginSnapshot) => void
  spawn?: LoginRunDeps['spawn']
}

export function createLoginDesk(deps: LoginDeskDeps) {
  /** The view last sent, less msLeft, which differs on every reading. */
  let sentView = ''
  const key = (v: LoginView): string => JSON.stringify({ ...v, msLeft: null })
  const get = (): LoginSnapshot => ({ view: deps.view(), run: run.state() })

  function push(): void {
    try {
      const snapshot = get()
      deps.send(snapshot)
      sentView = key(snapshot.view)
    } catch {
      /* the window asks again with get */
    }
  }

  async function check(): Promise<LoginSnapshot> {
    await deps.check()
    push()
    return get()
  }

  async function finished(): Promise<void> {
    try {
      deps.confirmed()
      // The first answer may come from a probe that was already out before the sign-in ended.
      if ((await deps.check()).loggedIn === false) await deps.check()
    } catch {
      /* core's own timer reads it later */
    }
    push()
  }

  const run = createLoginRun({
    spawn: deps.spawn,
    probe: deps.probe,
    onChange: (state) => {
      push()
      if (state.step === 'done') void finished()
    }
  })

  return {
    get,
    check,
    push,
    /** Sends a snapshot only if the view has changed since the last one. */
    changed(): void {
      try {
        if (key(deps.view()) !== sentView) push()
      } catch {
        /* looked at again on the next event */
      }
    },
    start: (): void => run.start(),
    cancel: (): void => run.cancel(),
    submitCode: (code: unknown): boolean => typeof code === 'string' && run.submitCode(code),
    async copyLink(): Promise<void> {
      const { url } = run.state()
      if (!url) throw new Error('There is no sign-in link to copy.')
      let copied = false
      try {
        await deps.clipboard.writeText(url)
        copied = (await deps.clipboard.readText()) === url
      } catch {
        /* reported below */
      }
      if (!copied) throw new Error('The link could not be copied.')
    }
  }
}
