// The plan limits and done-today panels, in plain words.
import { useState, type ReactNode } from 'react'
import { Icon } from './icons'
import type { ResourceSample, State } from './api'
import { badLine, byProject as groupTodos, marks } from './todoRows'

const tok = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
const minutesSince = (ms: number): number => Math.round((Date.now() - ms) / 60_000)
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** "in 2 h 10 min" or "Thu 09:00" for a reset time. */
function resetText(ms: number | null): string {
  if (!ms) return 'reset time not known yet'
  const m = Math.round((ms - Date.now()) / 60_000)
  if (m <= 0) return 'resets now'
  if (m < 60) return `resets in ${m} min`
  if (m < 24 * 60) return `resets in ${Math.floor(m / 60)} h ${m % 60} min`
  return `resets ${new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`
}

function Bar({ name, used, resets }: { name: string; used: number | null; resets: number | null }) {
  const hot = used !== null && used >= 80
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span style={{ fontSize: 15 }}>{name}</span>
        <span className="mono" style={{ fontSize: 13, color: hot ? '#fbbf24' : '#7dd3fc' }}>{used === null ? 'n/a' : `${Math.round(used)}% used`}</span>
      </div>
      <div className="bar" style={{ marginTop: 8 }} aria-hidden="true"><div style={{ width: `${Math.min(100, used ?? 0)}%`, background: hot ? '#fbbf24' : '#7dd3fc' }} /></div>
      <div className="mono small" style={{ marginTop: 6 }}>{used === null ? 'No reading yet' : resetText(resets)}</div>
    </div>
  )
}

const gb = (b: number | null): string => (b === null ? 'n/a' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`)
const pc = (v: number | null): string => (v === null ? 'n/a' : `${v < 10 ? v.toFixed(1) : Math.round(v)}%`)

function Meter({ name, value, detail }: { name: string; value: number | null; detail: string }) {
  return (
    <div className="pcm">
      <div className="pcm-head"><span>{name}</span><span className="mono small">{detail}</span></div>
      <div className="bar" aria-hidden="true"><div style={{ width: `${Math.min(100, value ?? 0)}%`, background: (value ?? 0) >= 85 ? '#fbbf24' : '#a78bfa' }} /></div>
    </div>
  )
}

/** The PC as a whole, then Jarvis's own parts: the window, each Claude session, speech recognition and the voice. */
function Resources({ st, res }: { st: State; res: ResourceSample | null }) {
  if (!res) return <p className="small">Measuring the PC…</p>
  const s = res.system
  const label = (id: string): string => st.sessions.find((x) => x.id === id)?.name ?? id
  const rows: [string, ResourceSample['app'] | undefined][] = [
    ['Jarvis window', res.app],
    ...Object.entries(res.panes).map(([id, u]) => [label(id), u] as [string, ResourceSample['app']]),
    ['Speech recognition', res.groups.speech],
    ['Jarvis voice', res.groups.voice],
    ['Other helpers (briefs, scripts)', res.groups.helpers]
  ]
  const shown = rows.filter((r): r is [string, ResourceSample['app']] => !!r[1] && (r[1].procs ?? 1) > 0)
  return (
    <div className="pc">
      <div className="pc-grid">
        <Meter name="Processor" value={s.cpu} detail={pc(s.cpu)} />
        <Meter name="Memory" value={s.ramUsed !== null && s.ramTotal ? (s.ramUsed / s.ramTotal) * 100 : null} detail={`${gb(s.ramUsed)} of ${gb(s.ramTotal)}`} />
        <Meter name="Graphics card" value={s.gpu} detail={pc(s.gpu)} />
        <Meter name="Graphics memory" value={s.vramUsed !== null && s.vramTotal ? (s.vramUsed / s.vramTotal) * 100 : null} detail={`${gb(s.vramUsed)} of ${gb(s.vramTotal)}`} />
      </div>
      <table className="pc-table">
        <thead><tr><th>Jarvis's parts</th><th>CPU</th><th>Memory</th><th>GPU</th><th>GPU mem</th></tr></thead>
        <tbody>
          {shown.map(([name, u]) => (
            <tr key={name}><td>{name}</td><td>{pc(u.cpu)}</td><td>{gb(u.ram)}</td><td>{pc(u.gpu)}</td><td>{gb(u.vram)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A closed-by-default group whose summary line says what is inside; the same look as the Settings groups. */
function Fold({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <details className="set-sec fold">
      <summary>
        <span className="set-title">{title}</span>
        {hint && <span className="set-hint">{hint}</span>}
        <Icon name="chevron" size={16} />
      </summary>
      <div className="set-body">{children}</div>
    </details>
  )
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
const pct1 = (v: number | null): string => (v === null ? 'n/a' : `${v.toFixed(1)}%`)
/** How many sources show up front; the rest are one click away. */
const TOP_SOURCES = 4

/** Where the tokens went: the total and the biggest sources first; every source, the biggest turns and tasks,
 * and the rough shares of the plan bars sit in closed groups below. */
function Breakdown({ plan }: { plan: NonNullable<State['plan']> }) {
  const [which, setWhich] = useState<'today' | 'five'>('today')
  const b = plan.breakdown
  if (!b) return <p className="small">Where the tokens went: n/a (LEDGER-NOT-READY), no usage has been read yet.</p>
  const w = b[which]
  const top = w.sources.slice(0, TOP_SOURCES)
  const rest = w.sources.length - top.length
  const biggestTurn = w.turns.reduce((m, t) => Math.max(m, t.tokens), 0)
  return (
    <section className="breakdown" aria-labelledby="tk-title">
      <div className="tk-head">
        <h3 id="tk-title" className="pc-title">Where the tokens went</h3>
        <div className="seg" role="group" aria-label="Period">
          <button className="seg-btn" aria-pressed={which === 'today'} onClick={() => setWhich('today')}>Today</button>
          <button className="seg-btn" aria-pressed={which === 'five'} onClick={() => setWhich('five')}>5-hour window</button>
        </div>
      </div>
      <div>
        <p className="tk-total"><span className="mono tk-num">{tok(w.total)}</span> tokens since {clock(w.from)}</p>
        {(w.total > 0 || w.cacheRead > 0) && <p className="small tk-sub">New input, newly cached and output. Another {tok(w.cacheRead)} were read again from cache, which costs much less.</p>}
        {w.note && <p className="small tk-sub">{w.note}</p>}
      </div>
      {w.sources.length === 0 ? <p className="tk-empty">No Jarvis session used tokens in this period.</p> : (
        <ul className="tk-src" aria-label={`Biggest ${plural(top.length, 'source')}`}>
          {top.map((s) => (
            <li key={s.src}>
              <div className="tk-row"><span className="tk-name">{s.src}</span><span className="mono tk-val">{tok(s.tokens)}</span></div>
              <div className="bar" aria-hidden="true"><div style={{ width: `${w.total ? Math.min(100, (s.tokens / w.total) * 100) : 0}%` }} /></div>
            </li>
          ))}
        </ul>
      )}
      <div className="tk-folds">
        {w.sources.length > 0 && (
          <Fold title="Every source" hint={rest > 0 ? `${rest} more, ${w.sources.length} in all` : `${w.sources.length} in all`}>
            <div className="tk-scroll">
              <table className="pc-table tk-table">
                <thead><tr><th>Source</th><th>Tokens</th><th>Sub-agents</th><th>Calls</th></tr></thead>
                <tbody>{w.sources.map((s) => <tr key={s.src}><td>{s.src}</td><td>{tok(s.tokens)}</td><td>{s.sub ? tok(s.sub) : '-'}</td><td>{s.calls}</td></tr>)}</tbody>
              </table>
            </div>
          </Fold>
        )}
        {w.turns.length > 0 && (
          <Fold title="Biggest Director turns" hint={`largest ${tok(biggestTurn)}`}>
            <div className="tk-scroll">
              <table className="pc-table tk-table">
                <thead><tr><th>At</th><th>Tokens</th><th>Context</th><th>Tools</th><th>Prompt chars</th></tr></thead>
                <tbody>{w.turns.map((t) => <tr key={t.at}><td>{clock(t.at)}{t.event && <span className="tk-quiet"> event</span>}</td><td>{tok(t.tokens)}</td><td>{tok(t.context)}</td><td>{t.toolCalls}</td><td>{t.promptChars === null ? 'n/a' : t.promptChars}</td></tr>)}</tbody>
              </table>
            </div>
          </Fold>
        )}
        {w.tasks.length > 0 && (
          <Fold title="Biggest lead tasks" hint={plural(w.tasks.length, 'task')}>
            <div className="tk-scroll">
              <table className="pc-table tk-table">
                <thead><tr><th>Lead</th><th>Lead's own</th><th>Sub-agents</th><th>Estimate</th></tr></thead>
                <tbody>{w.tasks.map((t) => <tr key={t.taskId}><td>{t.lead}</td><td>{tok(t.own)}</td><td>{tok(t.sub)}</td><td>{t.estimate === null ? 'n/a' : tok(t.estimate)}</td></tr>)}</tbody>
              </table>
            </div>
          </Fold>
        )}
        <Fold title="Share of the plan bars" hint="rough, by source">
          {[b.share.five, b.share.week].map((x) => (
            <div key={x.label} className="tk-share">
              <h4>{x.label[0].toUpperCase() + x.label.slice(1)} bar{x.usedPct === null ? '' : `, ${Math.round(x.usedPct)}% used`}</h4>
              {x.na ? <p className="small">{x.na}</p> : (
                <table className="pc-table tk-table">
                  <tbody>
                    {x.lines.slice(0, 5).map((l) => <tr key={l.src}><td>{l.src}</td><td>{pct1(l.pct)}</td></tr>)}
                    <tr><td>Not visible to Jarvis</td><td>{pct1(x.notVisiblePct)}</td></tr>
                  </tbody>
                </table>
              )}
            </div>
          ))}
          <p className="small">{b.rough}</p>
        </Fold>
      </div>
    </section>
  )
}

export function LimitsPanel({ st, res }: { st: State; res: ResourceSample | null }) {
  const [details, setDetails] = useState(false)
  const p = st.plan
  const five = st.limits?.fiveHour ?? null
  const week = st.limits?.sevenDay ?? null
  const ago = p?.readingAt ? minutesSince(p.readingAt) : null
  return (
    <div className="limits">
      <Bar name="5-hour window" used={five?.usedPct ?? null} resets={five?.resetsAt ?? null} />
      <Bar name="Weekly" used={week?.usedPct ?? null} resets={week?.resetsAt ?? null} />
      {p && (
        <dl className="facts">
          <div><dt>Jarvis has used today</dt><dd>{tok(p.jarvisTokens)} tokens</dd></div>
          <div><dt>Running leads may still use</dt><dd>{p.runningLeads ? `${tok(p.committedTokens)} tokens (${p.runningLeads} lead${p.runningLeads === 1 ? '' : 's'})` : 'nothing running'}</dd></div>
          {p.queued.length > 0 && <div><dt>Waiting to start</dt><dd>{p.queued.map((q) => `${q.project} at ${clock(q.startAt)}`).join(', ')}</dd></div>}
        </dl>
      )}
      {p && <Breakdown plan={p} />}
      <h3 className="pc-title">This PC</h3>
      <Resources st={st} res={res} />
      <button className="link" aria-expanded={details} onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'How these figures work'}</button>
      {details && p && (
        <div className="small limits-details">
          <p>The bars are your whole Claude plan, including use outside Jarvis, and Claude only reports them as whole percentages{ago !== null ? `; the last reading was ${ago < 1 ? 'just now' : `${ago} min ago`}` : ''}.</p>
          <p>{p.perPct ? `From its own readings, about ${tok(p.perPct)} Jarvis tokens move the 5-hour bar by 1%.` : 'Jarvis is still learning how many of its tokens move the 5-hour bar by 1%.'} It checks a task against what is left before starting it.</p>
          <p>Also read again from memory (much cheaper): {tok(p.cachedTokens)} tokens.</p>
        </div>
      )}
    </div>
  )
}

const OUTCOME: Record<string, string> = {
  done: 'Finished',
  stopped: 'Stopped',
  failed: "Didn't work",
  redirected: 'Changed course',
  interrupted: 'Paused for a restart',
  exited: 'Ended'
}
type Done = State['done'][number]
const outcomeLabel = (o: string): string => OUTCOME[o] ?? (o || 'unknown')
/** How many of the newest finished (or failed) tasks show up front. */
const LATEST = 5

/** One ended task: a status dot, the goal, and a quiet line of time, project, outcome (unless finished), minutes and tokens. */
function DoneRow({ d, project }: { d: Done; project?: boolean }) {
  const label = outcomeLabel(d.outcome)
  const dot = d.outcome === 'done' ? 'st-done' : d.outcome === 'failed' ? 'st-failed' : 'st-idle'
  const meta = [clock(Date.parse(d.at)), project ? d.project : '', d.outcome === 'done' ? '' : label, d.minutes !== null ? `${d.minutes} min` : 'min n/a', d.tokens !== null ? `${tok(d.tokens)} tokens` : 'tokens n/a']
  const missing = [d.minutes === null ? 'minutes' : '', d.tokens === null ? 'tokens' : ''].filter(Boolean).join(' and ')
  return (
    <li className="done-row">
      <span className={`dot ${dot}`} aria-hidden="true" />
      <span className="done-goal" title={d.goal}>{d.outcome === 'done' && <span className="sr">Finished: </span>}{d.goal || 'No goal recorded'}</span>
      <span className={`mono small done-meta${d.outcome === 'failed' ? ' done-meta-failed' : ''}`} title={missing ? `n/a: ${missing} not recorded for this task` : undefined}>{meta.filter(Boolean).join(' · ')}</span>
    </li>
  )
}

/** To-do: the open items by project, read only. */
export function TodoPanel({ st }: { st: State }) {
  const { items, bad } = st.todos
  const skipped = badLine(bad)
  if (typeof items === 'string') return <div className="done"><p className="inbox-empty">{items}</p></div>
  return (
    <div className="done">
      {!items.length && (
        <div>
          <p className="inbox-empty">Nothing on the lists.</p>
          <p className="small">Tell Jarvis, or send <span className="mono">todo &lt;project&gt; &lt;text&gt;</span> on Discord.</p>
        </div>
      )}
      {groupTodos(items).map((g) => (
        <section key={g.project}>
          <h3 className="lbl done-h">{g.project} · {g.items.length} open</h3>
          <ul className="done-list">
            {g.items.map((i) => (
              <li key={i.id} className="todo-row">
                <span className="todo-text">{i.text}</span>
                <span className="lead-chips">
                  {marks(i).map((m) => <span key={m.text} className={`chip ${m.warn ? 'chip-warn' : ''}`}>{m.text}</span>)}
                </span>
                {i.finishTest && <span className="small todo-finish">Done when: {i.finishTest}</span>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {skipped && <p className="small">{skipped}</p>}
    </div>
  )
}

/** Done today: how many finished, the latest finished (or failed) tasks, then every ended task by project in closed groups. */
export function DonePanel({ st }: { st: State }) {
  if (!st.done.length) return (
    <div className="done">
      <p className="inbox-empty">Nothing finished yet today.</p>
      <p className="small">Each task a lead finishes shows here, newest first.</p>
    </div>
  )
  const finished = st.done.filter((d) => d.outcome === 'done').length
  const latest = st.done.filter((d) => d.outcome === 'done' || d.outcome === 'failed').slice(0, LATEST)
  const byProject = new Map<string, Done[]>()
  for (const d of st.done) byProject.set(d.project, [...(byProject.get(d.project) ?? []), d])
  const other = new Map<string, number>()
  for (const d of st.done) if (d.outcome !== 'done') other.set(d.outcome, (other.get(d.outcome) ?? 0) + 1)
  const otherText = [...other].map(([o, n]) => `${n} ${outcomeLabel(o).toLowerCase()}`).join(', ')
  const showGroups = latest.length < st.done.length || byProject.size > 1
  return (
    <div className="done">
      <div>
        <p className="done-total"><span className="mono done-num">{finished}</span> {finished === 1 ? 'task' : 'tasks'} finished</p>
        <p className="small done-sub">{plural(st.done.length, 'task')} ended across {plural(byProject.size, 'project')}{otherText ? `; ${otherText}` : ''}.</p>
      </div>
      {latest.length > 0 && (
        <section aria-labelledby="done-latest">
          <h3 id="done-latest" className="lbl done-h">Latest</h3>
          <ul className="done-list">{latest.map((d) => <DoneRow key={d.at + d.goal} d={d} project />)}</ul>
        </section>
      )}
      {showGroups && (
        <section aria-labelledby="done-all" className="done-groups">
          <h3 id="done-all" className="lbl done-h">Everything, by project</h3>
          {[...byProject].map(([project, items]) => {
            const n = items.filter((d) => d.outcome === 'done').length
            return (
              <Fold key={project} title={project} hint={`${n} finished of ${items.length}`}>
                <ul className="done-list">{items.map((d) => <DoneRow key={d.at + d.goal} d={d} />)}</ul>
              </Fold>
            )
          })}
        </section>
      )}
    </div>
  )
}
