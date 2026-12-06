// The inbox: everything waiting on the user, most urgent first. Every item has one shape (src/shared/itemShape.ts):
// project, what it is, what is asked, the recommendation and default, buttons, a comment box, then the long detail.
// An item leaves only on the user's decision, made with buttons worded to match it and to what is in the box
// (src/shared/inboxButtons.ts). Converse hands the item to Jarvis to talk through.
// There is no dismiss: skipping an item leaves it here.
import { useEffect, useRef, useState } from 'react'
import { api, type Question } from './api'
import { boxHint, buttonsFor, chipLabel, enterFor, type InboxButton } from '../../shared/inboxButtons'
import { itemShape } from '../../shared/itemShape'
import { Finished } from './Finished'
import { BriefView } from './BriefView'

interface Props {
  items: Question[]
  topic: string | null
  refresh: () => void
  /** Called after Converse, so the screen can show the conversation. */
  onConverse?: () => void
  /** An item to scroll to and mark, when the inbox was opened from it. */
  focusId?: string | null
  /** Opens the login panel, for a Claude login item. */
  onLogin: () => void
}

const URGENCY = { now: 'Urgent', soon: 'Today', whenever: 'Can wait' } as const

const ageText = (ms: number): string => {
  const m = Math.round((Date.now() - ms) / 60_000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`
}
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
const untilText = (ms: number): string => {
  const m = Math.max(0, Math.round((ms - Date.now()) / 60_000))
  return m < 60 ? `in ${m} min` : `by ${clock(ms)}`
}

function Item({ q, onNow, focused, refresh, onConverse, onLogin }: { q: Question; onNow: boolean; focused: boolean; refresh: () => void; onConverse?: () => void; onLogin: () => void }) {
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!focused) return
    card.current?.focus({ preventScroll: true })
    card.current?.scrollIntoView({ block: 'nearest' })
  }, [focused])
  const [words, setWords] = useState('')
  const [note, setNote] = useState('')
  const [ticked, setTicked] = useState<number[]>([])
  const converse = (): void => void api.converse(q.id).then((r) => { setNote(r); refresh(); onConverse?.() })
  const entries = q.items ?? []
  const overturnable = !!q.overturnable && entries.length > 0
  const item = { ...q, overturnable }
  const shape = itemShape(item)
  const buttons = buttonsFor(item, ticked, words)
  const hint = boxHint(item, words)
  const tick = (n: number): void => setTicked((t) => (t.includes(n) ? t.filter((x) => x !== n) : [...t, n]))
  // A button without a decision records nothing (a bare "skip" in the box): the line under the box says so.
  const press = (b: InboxButton | null): void => {
    if (b?.open === 'login') return onLogin()
    if (b?.decision) void api.decide(q.id, b.decision, b.comment ?? '').then(refresh)
  }
  const btn = (b: InboxButton) => (
    <button key={b.label} className={`btn ${b.primary ? 'btn-primary' : 'btn-quiet'}`} onClick={() => press(b)}>{b.label}</button>
  )
  const hasDefault = q.kind === 'question' && !!q.default
  const hasContext = !!q.context && q.context.trim() !== q.question.trim()
  return (
    <div ref={card} tabIndex={-1} className={`card ask ask-u-${q.urgency} ask-k-${q.kind}${focused ? ' ask-focus' : ''}`}>
      <div className="ask-head">
        <span className="mono ask-project">{shape.project}</span>
        <span className={`urg urg-${q.urgency}`}>{URGENCY[q.urgency]}</span>
        <span className="kind">{chipLabel(item)}</span>
        {onNow && <span className="mono small ask-on">current topic</span>}
        <span className="mono small ask-age">asked {clock(q.askedAt)} · {ageText(q.askedAt)}</span>
      </div>
      <h3 className="ask-what">{shape.what}</h3>
      <p className="ask-text">{shape.asked}</p>
      {entries.length > 0 && (
        <ol className="ask-text">
          {entries.map((e) => (
            <li key={e.n} value={e.n}>
              {e.text}
              {overturnable && (
                <label className="small" style={{ marginLeft: 8 }}>
                  <input type="checkbox" checked={ticked.includes(e.n)} onChange={() => tick(e.n)} /> Overturn
                </label>
              )}
            </li>
          ))}
        </ol>
      )}
      {shape.inline && shape.detail && <div className="ask-detail">{shape.detail}</div>}

      {shape.recommendation && <p className="ask-rec"><strong>Recommended:</strong> {shape.recommendation}</p>}
      {q.kind === 'default' && (
        <div className="ask-default"><span>No answer in time, so this went ahead: <strong>{q.default}</strong></span></div>
      )}
      {hasDefault && (
        <div className="ask-default">
          <span>If you don't answer{q.deadline ? ` ${untilText(q.deadline)}` : ''}: <strong>{q.default}</strong></span>
          {buttons.filter((b) => b.isDefault).map(btn)}
        </div>
      )}

      <div className="ask-row">
        {buttons.filter((b) => !b.isDefault).map(btn)}
        <button className="btn btn-quiet ask-converse" onClick={converse} aria-label={`Converse about this with Jarvis: ${shape.asked}`}>Converse</button>
      </div>
      <input className="field" aria-label={`Your comment on: ${shape.asked}`} placeholder="Add a comment" value={words}
        onChange={(e) => setWords(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && !e.repeat && !e.nativeEvent.isComposing && press(enterFor(item, ticked, words))} />
      <p className="ask-hint" role="status">{hint}</p>

      {q.from === 'brief' && shape.detail && <BriefView text={shape.detail} />}
      {q.from !== 'brief' && !shape.inline && shape.detail && (
        <details className="ask-context">
          <summary>Full detail</summary>
          <div>{shape.detail}</div>
        </details>
      )}
      {hasContext && (
        <details className="ask-context">
          <summary>What was said</summary>
          <div>{q.context}</div>
        </details>
      )}
      {note && <p className="small ask-note" role="status">{note}</p>}
    </div>
  )
}

export function Inbox({ items, topic, refresh, onConverse, focusId, onLogin }: Props) {
  if (!items.length) return <><p className="inbox-empty">Nothing needs you. Jarvis will tell you when something does.</p><Finished /></>
  return (
    <div className="inbox">
      <p className="small inbox-hint">Each item stays until you decide it. Press Converse to talk one through with Jarvis, or say “let’s go through the first one”.</p>
      {items.map((q) => <Item key={q.id} q={q} onNow={!!topic && q.project === topic} focused={q.id === focusId} refresh={refresh} onConverse={onConverse} onLogin={onLogin} />)}
      <Finished />
    </div>
  )
}
