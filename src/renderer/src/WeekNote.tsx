// The weekly learning note: the latest week's headline, summary and proposals. Proposals only; nothing here
// changes anything. The text comes ready-made from main (src/shared/weekView.ts); this only lays it out.
import { useEffect, useState } from 'react'
import { api, type WeekReply } from './api'
import { markLabel, weekLabel } from './scorecardRows'

/** The latest weekly note (or an n/a line), refreshed when the backend says the scorecards changed. */
function useWeek(): WeekReply | string | null {
  const [week, setWeek] = useState<WeekReply | string | null>(null)
  useEffect(() => {
    let live = true
    const load = (): void => void api.scorecardsWeek().then((r) => live && setWeek(r)).catch(() => live && setWeek('n/a: the weekly note could not be read.'))
    load()
    const off = api.onScorecardsChanged(load)
    return () => {
      live = false
      off()
    }
  }, [])
  return week
}

export function WeekNote() {
  const week = useWeek()
  const [opened, setOpened] = useState('')
  const open = (): void => {
    void api.scorecardsOpenWeek().then(setOpened).catch(() => setOpened('Not opened: the weekly note could not be reached.'))
  }
  if (week === null) return null
  const view = typeof week === 'string' ? null : week.view
  return (
    <>
      <div className="lbl">Weekly learning note</div>
      {view === null ? (
        <p className="small">{typeof week === 'string' ? week : week.note}</p>
      ) : (
        <div className="card fin-row">
          <div className="fin-head">
            <span className="mono ask-project">{weekLabel(view.weekStart)}</span>
            <span className="fin-goal" title={view.headline}>{view.headline}</span>
          </div>
          {view.summaryNa !== null ? (
            <p className="small fin-line">{view.summaryNa}</p>
          ) : (
            view.summary.map((line, i) => <p key={i} className="small fin-line">{line}</p>)
          )}
          {view.proposals.length > 0 && (
            <ul className="week-props" aria-label="Proposals">
              {view.proposals.map((p) => (
                <li key={p.key}>
                  <span className={`kind${p.mark === 'worth building' ? ' mark-worth' : ''}`}>{markLabel(p.mark, p.earlierWeeks)}</span>
                  <p className="ask-text">{p.change}</p>
                  <p className="small fin-line">Cause: {p.cause}</p>
                </li>
              ))}
            </ul>
          )}
          <p className="small fin-line">Proposals only. Nothing changes until you decide.</p>
          <div className="ask-row">
            <button className="btn btn-quiet" disabled={!view.canOpen} title={view.canOpen ? undefined : 'The full note file is not there yet.'} aria-label="Open the full weekly learning note" onClick={open}>Open the full note</button>
          </div>
          {opened && <p className="small ask-note" role="status">{opened}</p>}
        </div>
      )}
    </>
  )
}
