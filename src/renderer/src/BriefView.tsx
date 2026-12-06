// The written brief laid out for the inbox card: a summary, titled sections, and one block per holding or watchlist
// name. The parsing is src/shared/briefView.ts; bold, italic and code come from rich.tsx.
import { readBrief, type BriefBlock, type BriefDoc } from '../../shared/briefView'
import { rich } from './rich'

type NameBlock = Extract<BriefBlock, { kind: 'name' }>

const isNa = (v: string): boolean => /^n\/a\b/i.test(v.trim())
const norm = (s: string): string => s.trim().toLowerCase()
const PAIR = ['jarvis expects', 'saved range']

function Value({ text }: { text: string }) {
  return <span className={isNa(text) ? 'brief-val brief-na' : 'brief-val'}>{rich(text)}</span>
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="brief-field">
      {label && <span className="mono brief-label">{label}</span>}
      <Value text={value} />
    </div>
  )
}

function Name({ b }: { b: NameBlock }) {
  const rest = b.fields.filter(([l]) => !['confidence', 'sources', ...PAIR].includes(norm(l)))
  const pair = PAIR.flatMap((p) => b.fields.filter(([l]) => norm(l) === p))
  const sources = b.fields.find(([l]) => norm(l) === 'sources')
  const moveText = b.fields.find(([l]) => norm(l) === 'move')?.[1] ?? ''
  const moveShown = /^[+\-−]?\s*\d+(?:\.\d+)?\s*%/.exec(moveText.trim())?.[0] ?? ''
  const dir = b.move === null ? 'flat' : b.move > 0 ? 'up' : b.move < 0 ? 'down' : 'flat'
  return (
    <article className="brief-name">
      <header className="brief-name-head">
        <span className="mono brief-ticker">{b.ticker}</span>
        {b.name && <span className="brief-company">{b.name}</span>}
        {b.confidence && <span className={`mono brief-conf brief-conf-${b.confidence}`}>{b.confidence} confidence</span>}
        {b.move !== null && <span className={`brief-move brief-move-${dir}`}>{moveShown}</span>}
      </header>
      {rest.length > 0 && <div className="brief-fields">{rest.map(([l, v], i) => <Field key={i} label={l} value={v} />)}</div>}
      {pair.length > 0 && <div className="brief-fields">{pair.map(([l, v], i) => <Field key={i} label={l} value={v} />)}</div>}
      {sources && <p className="mono brief-sources"><span className="brief-label">{sources[0]}</span> <Value text={sources[1]} /></p>}
    </article>
  )
}

function Block({ b }: { b: BriefBlock }) {
  if (b.kind === 'name') return <Name b={b} />
  if (b.kind === 'paragraph') return <p className="brief-p">{rich(b.text)}</p>
  if (b.kind === 'list') return <ul className="brief-list">{b.items.map((t, i) => <li key={i}>{rich(t)}</li>)}</ul>
  return (
    <div className="brief-table-wrap">
      <table className="brief-table">
        {b.header.length > 0 && <thead><tr>{b.header.map((h, i) => <th key={i} scope="col">{rich(h)}</th>)}</tr></thead>}
        <tbody>{b.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{rich(c)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}

export function BriefView({ text }: { text: string }) {
  const doc: BriefDoc = readBrief(text)
  return (
    <div className="brief">
      {doc.sections.map((s, i) => {
        const summary = norm(s.title) === 'summary'
        return (
          <section key={i} className={summary ? 'brief-section brief-summary' : 'brief-section'}>
            {s.title && <h4 className="brief-h">{s.title}</h4>}
            {s.blocks.map((b, j) => <Block key={j} b={b} />)}
          </section>
        )
      })}
    </div>
  )
}
