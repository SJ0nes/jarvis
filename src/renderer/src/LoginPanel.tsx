// The desk's Claude sign-in: the login countdown chip, and a pop-up with the sign-in link and a box for the code.
// The code lives only in this component's state until it is sent: never logged, stored or shown anywhere else.
import { useEffect, useState, type FormEvent } from 'react'
import type { LoginState } from '../../main/loginRun.ts'
import { Icon } from './icons'
import { loginText, stepText, type LoginView } from './loginText.ts'

/** The countdown. The warnings differ by their words and borders as well as their colour. */
export function LoginChip({ view, onStart }: { view: LoginView; onStart?: () => void }): React.JSX.Element {
  const t = loginText(view)
  return (
    <div className="login-status">
      <span className={`chip login-chip login-${t.kind}`} role="status">{t.text}</span>
      {t.canLogIn && onStart && <button className="btn" onClick={onStart}>Log in</button>}
    </div>
  )
}

interface Props {
  run: LoginState
  view: LoginView
  onStart: () => void
  onCancel: () => void
  /** False if the code was refused. */
  onSubmitCode: (code: string) => boolean | Promise<boolean>
  onCopy: (url: string) => void | Promise<void>
  onClose: () => void
}

export function LoginPanel({ run, view, onStart, onCancel, onSubmitCode, onCopy, onClose }: Props): React.JSX.Element {
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const [said, setSaid] = useState('')
  const busy = run.step === 'starting' || run.step === 'link' || run.step === 'checking'

  // A code typed for one link is dropped as soon as that sign-in moves on.
  useEffect(() => {
    setCode('')
    setSaid('')
  }, [run.step, run.url])

  const close = (): void => {
    setCode('')
    onClose()
  }
  const cancel = (): void => {
    setCode('')
    onCancel()
  }
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    const typed = code
    if (!typed.trim() || sending) return
    setCode('')
    setSaid('')
    setSending(true)
    let ok = false
    try {
      ok = await onSubmitCode(typed)
    } catch {
      // The error is dropped: it could repeat the code.
    }
    setSending(false)
    if (!ok) setSaid('The code was not accepted. Paste it again.')
  }
  const copy = async (url: string): Promise<void> => {
    try {
      await onCopy(url)
      setSaid('Link copied.')
    } catch {
      setSaid('Could not copy. Select the link and copy it.')
    }
  }

  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }}>
      <section className="sheet" role="dialog" aria-modal="true" aria-label="Claude login">
        <div className="sheet-head">
          <h2>Claude login</h2>
          <button className="ibtn" aria-label="Close" autoFocus onClick={close}><Icon name="close" /></button>
        </div>
        <LoginChip view={view} />
        <p className="login-step" role={run.step === 'failed' ? 'alert' : 'status'}>{stepText(run)}</p>
        {run.step === 'link' && run.url !== null && (
          <>
            <div className="card login-link">
              <span className="mono login-url">{run.url}</span>
              <button className="btn" onClick={() => void copy(run.url!)}>Copy link</button>
            </div>
            <form className="login-code" onSubmit={(e) => void submit(e)}>
              <input className="field mono" type="text" aria-label="Sign-in code" placeholder="Paste the code" autoComplete="off" autoCorrect="off"
                autoCapitalize="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
              <button className="btn btn-primary" type="submit" disabled={sending || !code.trim()}>{sending ? 'Sending…' : 'Send code'}</button>
            </form>
          </>
        )}
        {said && <p className="login-said" role="status">{said}</p>}
        <div className="login-actions">
          {busy ? (
            <button className="btn btn-quiet" onClick={cancel}>Cancel</button>
          ) : run.step === 'done' && !loginText(view).canLogIn ? (
            // A sign-in that ended long ago stays "done": if the login has run out since, another can be started.
            <button className="btn" onClick={close}>Done</button>
          ) : (
            <button className="btn btn-primary" onClick={onStart}>{run.step === 'failed' ? 'Try again' : 'Log in'}</button>
          )}
        </div>
      </section>
    </div>
  )
}
