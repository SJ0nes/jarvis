// The plan-limit safeguard on the main screen: the plan line, Pause everything / Resume, and "Safe to shut down?".
import { useEffect, useState } from 'react'
import { api, type PlanView, type ShutReading } from './api'
import { afterAction, planLine } from './planLine'

export function PlanGuard({ plan, onChange }: { plan: PlanView | null | undefined; onChange: () => void }): React.JSX.Element | null {
  const [shut, setShut] = useState<ShutReading | null>(null)
  const [busy, setBusy] = useState(false)
  // `expect` is the held state the note was written for; the note goes when the hold changes away from it.
  const [said, setSaid] = useState<{ text: string; expect: boolean } | null>(null)
  const held = plan?.held
  useEffect(() => {
    setSaid((s) => (s && s.expect !== held ? null : s))
  }, [held])
  if (!plan) return null
  const text = planLine(plan)
  const act = async (f: () => Promise<string>): Promise<void> => {
    setBusy(true)
    const expect = !plan.held
    try {
      setSaid({ text: afterAction(await f(), plan), expect })
    } catch {
      setSaid({ text: 'That did not go through.', expect: plan.held })
    } finally {
      setBusy(false)
      onChange()
    }
  }
  const check = async (): Promise<void> => {
    setBusy(true)
    try {
      setShut(await api.planShut())
    } catch {
      setShut(null)
      setSaid({ text: 'The shut-down check could not run.', expect: plan.held })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="plan-guard">
      {text && <p className={`hint plan-line ${plan.held ? 'plan-held' : ''}`}>{text}</p>}
      <div className="plan-actions">
        {plan.held ? (
          <button className="plan-btn" disabled={busy} onClick={() => void act(api.planResume)}>Resume</button>
        ) : (
          <button className="plan-btn" disabled={busy} onClick={() => void act(api.planPause)}>Pause everything</button>
        )}
        <button className="plan-btn" disabled={busy} onClick={() => void check()}>Safe to shut down?</button>
      </div>
      {said && said.text && said.expect === plan.held && <p className="hint plan-line">{said.text}</p>}
      {shut && (
        <div className="plan-shut" role="status">
          <p className={`plan-summary ${shut.safe ? 'plan-yes' : ''}`}>{shut.summary}</p>
          {shut.rows.map((r) => (
            <p key={r.id} className="hint plan-row">
              <span className={`plan-verdict plan-${r.verdict === 'n/a' ? 'na' : r.verdict}`}>{r.verdict}</span> {r.name}
              {r.reasons.length > 0 && `: ${r.reasons.join('; ')}`}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}
