// The parts of first-run setup around the form: the "This PC" checks, folder trust, and the optional connections.
import { useEffect, useState } from 'react'
import { api, type Check } from './api'
import { Finnhub } from './Connectors'
import { Discord } from './Discord'

const MARK: Record<Check['state'], string> = { ok: 'st-working', fail: 'st-needs', 'n/a': 'st-needs' }
const WORD: Record<Check['state'], string> = { ok: 'OK', fail: 'Needed', 'n/a': 'n/a' }

/** What Jarvis needs on this PC. `before` runs ahead of each Check again. */
export function ThisPc({ result, before }: { result?: (allOk: boolean) => void; before?: () => Promise<void> }) {
  const [checks, setChecks] = useState<Check[] | null>(null)
  const [busy, setBusy] = useState(true)
  async function look(): Promise<void> {
    const c = await api.preflight()
    setChecks(c)
    setBusy(false)
    result?.(c.every((x) => x.state === 'ok'))
  }
  async function again(): Promise<void> {
    setBusy(true)
    await before?.()
    await look()
  }
  useEffect(() => {
    void look()
    // Runs once; Check again repeats it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <fieldset className="mapstep">
      <legend>This PC</legend>
      {checks?.map((c) => (
        <div key={c.id} className="set-field">
          <div className="pc-line">
            <span className={`dot ${MARK[c.state]}`} aria-hidden="true" />
            <span>{c.label}: {WORD[c.state]}</span>
          </div>
          <span className="set-note">{c.detail}</span>
          {c.fix && <code className="pre">{c.fix}</code>}
        </div>
      ))}
      {checks?.some((c) => c.state !== 'ok') && <span className="set-note">After installing something, close Jarvis and open it again if Check again still does not find it.</span>}
      <button type="button" className="btn" disabled={busy} onClick={() => void again()}>{busy ? 'Checking…' : 'Check again'}</button>
    </fieldset>
  )
}

/** Names each folder Claude Code does not trust yet. Jarvis never writes Claude Code's settings: the user accepts. */
export function TrustStep({ done }: { done: () => void }) {
  const [waiting, setWaiting] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  async function look(): Promise<void> {
    setBusy(true)
    const left = (await api.trust()).filter((f) => !f.trusted).map((f) => f.folder)
    setBusy(false)
    if (left.length) setWaiting(left)
    else done()
  }
  useEffect(() => {
    void look()
    // Runs once; Check again repeats it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  if (!waiting) return null
  return (
    <Page>
      <p className="setup-text">Claude Code asks before it works in a new folder. For each folder below, open a terminal there, run <code>claude</code>, accept that you trust the folder, then close it.</p>
      {waiting.map((f) => <code key={f} className="pre setup-folder">{f}</code>)}
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void look()}>{busy ? 'Checking…' : 'Check again'}</button>
    </Page>
  )
}

export function Extras({ done }: { done: () => void }) {
  return (
    <Page>
      <p className="setup-text">Optional: connect these now or later in Settings. Keys are stored only on this PC, in Jarvis&rsquo;s data folder.</p>
      <fieldset className="mapstep">
        <legend>Discord</legend>
        <Discord />
      </fieldset>
      <Finnhub />
      <button type="button" className="btn btn-primary" onClick={done}>Continue to Jarvis</button>
    </Page>
  )
}

export function Page({ children }: { children: React.ReactNode }) {
  return (
    <div className="jv">
      <div className="setup">
        <div className="panel">
          <span className="wordmark">JARVIS</span>
          {children}
        </div>
      </div>
    </div>
  )
}
