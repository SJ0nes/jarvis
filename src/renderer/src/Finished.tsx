// Finished tasks of the last 7 days, and the thumbs the user may give each one. Thumbs are optional: nothing here
// prompts, counts or files an inbox item. A thumb can be changed; the latest one wins.
import { useEffect, useState } from 'react'
import { api, type Entry } from './api'
import { Icon } from './icons'
import { clip, finishedRows, thumbsLine, type Row } from './scorecardRows'
import { WeekNote } from './WeekNote'

/** The scorecard entries (or an n/a line), refreshed when the backend says they changed. */
export function useEntries(): Entry[] | string | null {
  const [entries, setEntries] = useState<Entry[] | string | null>(null)
  useEffect(() => {
    let live = true
    const load = (): void => void api.scorecardsList().then((r) => live && setEntries(r.entries)).catch(() => live && setEntries('n/a: the finished tasks could not be read.'))
    load()
    const off = api.onScorecardsChanged(load)
    return () => {
      live = false
      off()
    }
  }, [])
  return entries
}

export function Thumbs({ taskId, label, thumb }: { taskId: string; label: string; thumb: Row['thumb'] }) {
  const [words, setWords] = useState('')
  const [note, setNote] = useState('')
  const rate = (up: boolean): void => {
    void api.scorecardsRate(taskId, up, words.trim()).then((r) => { setNote(r); setWords('') }).catch(() => setNote('Not saved: the thumb could not be sent.'))
  }
  return (
    <>
      <div className="thumbs">
        <button className={`ibtn${thumb?.up === true ? ' ibtn-on' : ''}`} aria-pressed={thumb?.up === true} aria-label={`Thumbs up for ${label}`} onClick={() => rate(true)}><Icon name="thumbUp" size={16} /></button>
        <button className={`ibtn${thumb?.up === false ? ' ibtn-on' : ''}`} aria-pressed={thumb?.up === false} aria-label={`Thumbs down for ${label}`} onClick={() => rate(false)}><Icon name="thumbDown" size={16} /></button>
        <input className="field" aria-label={`Your words on ${label} (optional)`} placeholder="Optional words" value={words} onChange={(e) => setWords(e.target.value)} />
      </div>
      {thumb?.words && <p className="small fin-line">Your words: {thumb.words}</p>}
      {note && <p className="small ask-note" role="status">{note}</p>}
    </>
  )
}

export function Finished() {
  const entries = useEntries()
  // The window is counted from when the list was read, so a render never reads the clock.
  const [readAt, setReadAt] = useState(0)
  useEffect(() => setReadAt(Date.now()), [entries])
  if (entries === null || readAt === 0) return null
  const rows = finishedRows(entries, readAt)
  return (
    <section className="fin" aria-label="Finished tasks">
      <WeekNote />
      <div className="lbl">Finished, last 7 days · your thumbs</div>
      {typeof rows !== 'string' && <p className="small fin-line">{thumbsLine(rows)}</p>}
      {typeof rows === 'string' ? (
        <p className="small">{rows}</p>
      ) : rows.length === 0 ? (
        <p className="small">No tasks finished in the last 7 days.</p>
      ) : (
        rows.map((r) => (
          <div key={r.taskId} className="card fin-row">
            <div className="fin-head">
              <span className="mono ask-project">{r.who}</span>
              <span className="fin-goal" title={r.goal}>{clip(r.goal, 160)}</span>
            </div>
            <p className="small fin-line">{r.ended} · {r.outcome}</p>
            <p className="small fin-line">{r.tokens} · {r.minutes}</p>
            {r.thumb && <p className="small fin-line">Your thumb: {r.thumb.up ? 'up' : 'down'}</p>}
            {r.judged && <p className="small fin-line">{r.judged}</p>}
            <Thumbs taskId={r.taskId} label={r.who} thumb={r.thumb} />
          </div>
        ))
      )}
    </section>
  )
}
