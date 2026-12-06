// One lead in detail: a recap from its progress note, its goal, budget against what it has used (live), its sub-agents, what it did last, its
// questions, and buttons to message, pause or stop it. Everything is read from files by the main process, so
// opening this costs no tokens; it refreshes every 3 seconds while open.
import { useEffect, useRef, useState } from 'react'
import { firstSentence } from '../../shared/itemShape'
import type { SectionKind, TaskState } from '../../shared/leadRecap.ts'
import { api, type LeadDetail } from './api'
import { Thumbs, useEntries } from './Finished'
import { Icon } from './icons'
import { clip, latestFor, rowOf } from './scorecardRows'
import { rich } from './rich'

interface Props {
  id: string
  statusText: (s: string) => string
  tok: (n: number) => string
  onGone: () => void
  /** Opens the inbox at one item. */
  onOpenInbox: (id: string) => void
}

const STATE_WORDS: Record<TaskState, string> = {
  starting: 'Starting on its goal',
  working: 'Working on its task',
  waiting: 'Waiting on you',
  idle: 'Idle',
  finished: 'Task finished',
  paused: 'Told to pause for budget'
}

const KIND_ORDER: SectionKind[] = ['waiting', 'done', 'next', 'goal', 'other']

const when = (ms: number): string => {
  const d = new Date(ms)
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`
}

/** What is done, left and waiting, from the lead's own note. Its words are untrusted: text nodes only. */
function Recap({ d, onRead }: { d: LeadDetail; onRead: () => void }) {
  const { state, updatedAt, sections } = d.recap
  const at = updatedAt === null ? '' : when(updatedAt)
  // An empty "waiting" section is not waiting on anyone, so it goes last and stays quiet.
  const rank = (s: (typeof sections)[number]): number => (s.kind === 'waiting' && s.empty ? KIND_ORDER.length : KIND_ORDER.indexOf(s.kind))
  return (
    <section className="card recap">
      <div className="recap-head">
        <h3 className="recap-state">{STATE_WORDS[d.taskState]}</h3>
        {state === 'ok' && <span className="mono small">Note updated {at}</span>}
      </div>
      {state === 'missing' && <p className="recap-none">No progress note.</p>}
      {state === 'stale' && <p className="recap-none">Progress note last updated before this task began ({at}).</p>}
      {state === 'ok' && sections.length === 0 && <p className="recap-none">The progress note is empty.</p>}
      {[...sections].sort((a, b) => Number(!!b.latest) - Number(!!a.latest) || rank(a) - rank(b)).map((s, i) => (
        <div key={i} className={`recap-sec${s.kind === 'waiting' && !s.empty ? ' recap-waiting' : ''}`}>
          <h4 className="lbl">{s.heading ? rich(s.heading) : 'Opening note'}</h4>
          {s.empty ? (
            <p className="recap-none">Nothing.</p>
          ) : (
            <ul>{s.lines.map((line, n) => <li key={n}>{rich(line)}</li>)}</ul>
          )}
          {!s.empty && s.more > 0 && <button className="recap-link" onClick={onRead}>+{s.more} more in the full note</button>}
        </div>
      ))}
      {d.recap.file !== null && <button className="btn btn-quiet recap-read" onClick={onRead}>Read the full note</button>}
    </section>
  )
}

function Meter({ label, used, budget, estimate, unit }: { label: string; used: number; budget: number; estimate: number; unit: (n: number) => string }) {
  const share = budget > 0 ? used / budget : 0
  const tone = share >= 1 ? 'over' : share >= 0.8 ? 'near' : 'ok'
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="lbl">{label}</span>
        <span className="mono small">{unit(used)} of {unit(budget)} <span className="meter-est">(estimate {unit(estimate)})</span></span>
      </div>
      <div className="meter-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={budget} aria-valuenow={used}>
        <span className={`meter-fill meter-${tone}`} style={{ width: `${Math.min(100, share * 100)}%` }} />
        <span className="meter-mark" style={{ left: `${budget > 0 ? Math.min(100, (estimate / budget) * 100) : 50}%` }} />
      </div>
    </div>
  )
}

const ago = (iso: string): string => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`
}

export function LeadPanel({ id, statusText, tok, onGone, onOpenInbox }: Props) {
  const [d, setD] = useState<LeadDetail | null | undefined>(undefined)
  const entries = useEntries()
  const [msg, setMsg] = useState('')
  const [note, setNote] = useState('')
  const [confirmStop, setConfirmStop] = useState(false)
  const full = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    let live = true
    const load = (): void => void api.leadDetail(id).then((x) => live && setD(x))
    load()
    const t = setInterval(load, 3000)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [id])

  if (d === undefined) return <p className="small">Loading…</p>
  if (d === null)
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p style={{ margin: 0 }}>This lead has ended.</p>
        <button className="btn" style={{ alignSelf: 'flex-start' }} onClick={onGone}>Back to sessions</button>
      </div>
    )

  const send = async (): Promise<void> => {
    const text = msg.trim()
    if (!text) return
    const ok = await api.leadMessage(id, text)
    setNote(ok ? 'Sent. Jarvis has been told too.' : 'Not sent: the lead could not take it.')
    if (ok) setMsg('')
  }
  const mins = (n: number): string => `${n} min`
  const working = d.subAgents.filter((s) => s.status === 'working').length
  const readFull = (): void => {
    const el = full.current
    if (!el) return
    el.open = true
    el.querySelector('summary')?.focus({ preventScroll: true })
    el.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }
  const last = d.lastTask
  const latest = entries === null ? null : latestFor(entries, d)
  const finished = latest ? rowOf(latest) : null

  return (
    <div className="lead">
      <div className="lead-chips">
        <span className={`chip st-chip-${d.status}`}><span className={`dot st-${d.status}`} aria-hidden="true" />{statusText(d.status)}</span>
        <span className="chip mono">{d.model} · {d.effort} effort</span>
        <span className="chip mono">{d.project}</span>
        {d.paused && d.task && <span className="chip chip-warn">Told to pause for budget</span>}
      </div>

      {d.stuck && (
        <div className="card card-warn" role="alert">
          It has not started on its goal, even after Jarvis sent it again. Stop it and ask Jarvis to start it again.
        </div>
      )}

      {d.questions.length > 0 && (
        <section className="card card-warn">
          <div className="lbl">In your inbox</div>
          <div className="recap-asks">
            {d.questions.map((q) => (
              <button key={q.id} className="btn btn-quiet recap-ask" onClick={() => onOpenInbox(q.id)}>
                <span>{rich(q.question)}</span>
                <Icon name="chevron" size={16} />
              </button>
            ))}
          </div>
        </section>
      )}

      <Recap d={d} onRead={readFull} />

      {/* The lead's own words: plain text, nothing to decide here. Keyed by time so an open one stays open over a refresh. */}
      {!!d.reports?.length && (
        <section className="card">
          <div className="lbl">Reports</div>
          {d.reports.map((r) => (
            <details key={r.at} className="report">
              <summary><span className="mono small">{when(r.at)}</span>{firstSentence(r.text)}</summary>
              <div className="report-text">{r.text}</div>
            </details>
          ))}
        </section>
      )}

      {d.task ? (
        <section className="card">
          <div className="lbl">Goal</div>
          <p className="lead-goal">{d.task.goal}</p>
          <Meter label="Time" used={d.used.minutes} budget={d.task.budget.minutes} estimate={d.task.estimate.minutes} unit={mins} />
          {d.used.tokens === null ? (
            <p className="small">Tokens: n/a (no transcript found), budget {tok(d.task.budget.tokens)}.</p>
          ) : (
            <Meter label="Tokens" used={d.used.tokens} budget={d.task.budget.tokens} estimate={d.task.estimate.tokens} unit={tok} />
          )}
          {Object.keys(d.byModel).length > 0 && (
            <div className="mono small">By model, whole session: {Object.entries(d.byModel).map(([m, n]) => `${m} ${tok(n)}`).join(' · ')}</div>
          )}
        </section>
      ) : last ? (
        <section className="card">
          <div className="lbl">Closed task: {last.outcome}</div>
          <p className="lead-goal">{last.goal}</p>
          <Meter label="Time" used={last.used.minutes} budget={last.budget.minutes} estimate={last.estimate.minutes} unit={mins} />
          {last.used.tokens === null ? (
            <p className="small">Tokens: n/a (no transcript found), budget {tok(last.budget.tokens)}.</p>
          ) : (
            <Meter label="Tokens" used={last.used.tokens} budget={last.budget.tokens} estimate={last.estimate.tokens} unit={tok} />
          )}
        </section>
      ) : (
        <section className="card"><span className="small">No open task. Tokens used so far: {d.used.tokens === null ? 'n/a (no transcript found)' : tok(d.used.tokens)}.</span></section>
      )}

      {finished && (
        <section className="card">
          <div className="lbl">Latest finished task: {finished.outcome}</div>
          <p className="small fin-line">{clip(finished.goal, 160)}</p>
          <Thumbs taskId={finished.taskId} label={d.name} thumb={finished.thumb} />
        </section>
      )}

      <section className="card">
        <div className="lbl">Sub-agents{d.subAgents.length > 0 && <span className="mono small">{' '}({d.subAgents.length}{working ? `, ${working} working` : ''})</span>}</div>
        {d.subAgents.length === 0 ? (
          <p className="small" style={{ margin: '8px 0 0' }}>None started yet.</p>
        ) : (
          <ul className="subs">
            {d.subAgents.map((s) => (
              <li key={s.id} className="sub">
                <span className={`dot st-${s.status === 'working' ? 'working' : s.status === 'done' ? 'done' : 'idle'}`} aria-hidden="true" />
                <span className="sub-task">{s.task}</span>
                <span className="mono small sub-meta">{s.model} · {statusText(s.status)} · {tok(s.tokens)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <div className="lbl">Recent activity</div>
        {d.activity.length === 0 ? (
          <p className="small" style={{ margin: '8px 0 0' }}>Nothing yet.</p>
        ) : (
          <ul className="acts">
            {d.activity.map((a, i) => (
              <li key={i}><span className="mono small act-at">{a.at ? ago(a.at) : ''}</span><span className="act-text">{a.text}</span></li>
            ))}
          </ul>
        )}
        {d.lastReply && (
          <>
            <div className="lbl" style={{ marginTop: 12 }}>Last reply</div>
            <p className="lead-reply">{d.lastReply}</p>
          </>
        )}
      </section>

      <details className="card" ref={full}>
        <summary className="lbl">Progress note</summary>
        <pre className="pre" style={{ marginTop: 8 }}>{d.progress}</pre>
      </details>

      <section className="lead-actions">
        <div className="lead-send">
          <input className="field" placeholder={`Message ${d.name}`} value={msg} onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void send()} />
          <button className="btn btn-primary" disabled={!msg.trim()} onClick={() => void send()}>Send</button>
        </div>
        <div className="lead-buttons">
          <button className="btn" onClick={() => void api.leadPause(id).then((ok) => setNote(ok ? 'Paused: its current step was interrupted. It waits for a message.' : 'Could not pause it.'))}>
            <Icon name="pause" size={18} /> Pause
          </button>
          {confirmStop ? (
            <>
              <button className="btn btn-danger" onClick={() => void api.leadStop(id).then((ok) => (ok ? onGone() : setNote('Could not stop it.')))}>Stop it now</button>
              <button className="btn btn-quiet" autoFocus onClick={() => setConfirmStop(false)}>Keep it running</button>
            </>
          ) : (
            <button className="btn" onClick={() => setConfirmStop(true)}><Icon name="stop" size={18} /> Stop</button>
          )}
        </div>
        {note && <span className="small" role="status">{note}</span>}
      </section>
    </div>
  )
}
