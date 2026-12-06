// Settings, Connectors: the user's own Garmin and Trading 212 keys, the morning brief and the usage reserve line. Keys go straight to the
// main process, which keeps them in the data folder; this window only learns whether one is set.
import { useEffect, useState } from 'react'
import { api, type BriefSettings, type Connectors as State, type WatchSettings } from './api'

const DAYS: [number, string][] = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri']]

/** The Finnhub key, in Settings and in first-run setup's optional step. */
export function Finnhub() {
  const [saved, setSaved] = useState<boolean | null>(null)
  const [value, setValue] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const load = (): void => void api.connectors().then((s) => setSaved(s.keys.finnhub))
  useEffect(load, [])
  async function test(): Promise<void> {
    setBusy(true)
    setNote('Checking…')
    setNote(await api.testConnector('finnhub'))
    setBusy(false)
  }
  async function save(key: string): Promise<void> {
    const errs = await api.setKeys({ finnhubKey: key })
    if (errs.length) return setNote(errs.join(' '))
    setValue('')
    load()
    if (key) await test()
    else setNote('Removed.')
  }
  if (saved === null) return null
  return (
    <div className="set-field">
      <span className="lbl">Finnhub {saved ? '· key saved' : '· no key'}</span>
      <span className="set-note">Free key from finnhub.io (sign up, then Dashboard). Adds US company news and earnings dates to the brief; without it the brief uses Google News.</span>
      <div className="set-row">
        <input className="field" type="password" autoComplete="off" aria-label="Finnhub API key" placeholder={saved ? 'Paste a new key to replace it' : 'Paste your key'} value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn" disabled={!value.trim()} onClick={() => void save(value)}>Save</button>
        {saved && <button className="btn btn-quiet" disabled={busy} onClick={() => void test()}>Test</button>}
        {saved && <button className="btn btn-quiet" onClick={() => void save('')}>Remove</button>}
      </div>
      {note && <span className="set-note" role="status">{note}</span>}
    </div>
  )
}

export function Connectors({ running }: { running: boolean }) {
  const [st, setSt] = useState<State | null>(null)
  const [garmin, setGarmin] = useState('')
  const [key, setKey] = useState('')
  const [secret, setSecret] = useState('')
  const [note, setNote] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState('')
  const [draft, setDraft] = useState<{ fivePct?: string; weekPct?: string; fiveWindPct?: string; weekWindPct?: string }>({})
  const load = (): void => void api.connectors().then(setSt)
  useEffect(load, [])
  const say = (k: string, t: string): void => setNote((n) => ({ ...n, [k]: t }))

  async function test(k: 'garmin' | 't212'): Promise<void> {
    setBusy(k)
    say(k, 'Checking…')
    say(k, await api.testConnector(k))
    setBusy('')
  }
  async function save(k: 'garmin' | 't212', change: Record<string, string>, check = true): Promise<void> {
    const errs = await api.setKeys(change)
    if (errs.length) return say(k, errs.join(' '))
    setGarmin('')
    setKey('')
    setSecret('')
    load()
    if (check) await test(k)
    else say(k, 'Removed.')
  }
  async function saveBrief(b: BriefSettings): Promise<void> {
    setSt((s) => (s ? { ...s, brief: b } : s))
    const errs = await api.setBrief(b)
    if (errs.length) return say('brief', `Not saved: ${errs.join(', ')}.`)
    say('brief', 'Saved.')
    load()
  }
  async function saveWatch(w: WatchSettings): Promise<void> {
    setSt((s) => (s && s.watch ? { ...s, watch: { ...s.watch, settings: w } } : s))
    const errs = await api.setWatch(w)
    if (errs.length) say('watch', `Not saved: ${errs.join(', ')}.`)
    else say('watch', 'Saved.')
    load()
  }
  async function saveReserve(k: 'fivePct' | 'weekPct' | 'fiveWindPct' | 'weekWindPct', v: number | null): Promise<void> {
    const errs = await api.setReserve({ [k]: v })
    if (errs.length) return say('reserve', `Not saved: ${errs.join(', ')}.`)
    setDraft((d) => ({ ...d, [k]: undefined }))
    say('reserve', 'Saved.')
    load()
  }
  if (!st) return null
  const w = st.watch?.settings
  const ws = st.watch?.status
  const at = (iso: string | null): string => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'n/a (not checked yet)')
  const b = st.brief
  const days = b.days ?? [1, 2, 3, 4, 5]

  return (
    <>
      <div className="set-field">
        <span className="lbl">Garmin {st.keys.garmin ? '· key saved' : '· no key'}</span>
        <span className="set-note">Your personal API key from Garmin Connect (Settings, Personal API Key). Read only: sleep, steps and workouts.</span>
        <div className="set-row">
          <input className="field" type="password" autoComplete="off" aria-label="Garmin personal API key" placeholder={st.keys.garmin ? 'Paste a new key to replace it' : 'Paste your key'} value={garmin} onChange={(e) => setGarmin(e.target.value)} />
          <button className="btn" disabled={!garmin.trim()} onClick={() => void save('garmin', { garminKey: garmin })}>Save</button>
          {st.keys.garmin && <button className="btn btn-quiet" disabled={busy === 'garmin'} onClick={() => void test('garmin')}>Test</button>}
          {st.keys.garmin && <button className="btn btn-quiet" onClick={() => void save('garmin', { garminKey: '' }, false)}>Remove</button>}
        </div>
        {note.garmin && <span className="set-note" role="status">{note.garmin}</span>}
      </div>

      <div className="set-field">
        <span className="lbl">Trading 212 {st.keys.t212 ? `· key saved (${st.keys.t212Env === 'demo' ? 'practice' : 'live'} account)` : '· no key'}</span>
        <span className="set-note">Make a key in the Trading 212 app (Settings, API) with read permissions only: Account data and Portfolio. Jarvis never trades; a read-only key makes sure of it.</span>
        <div className="set-row">
          <input className="field" type="password" autoComplete="off" aria-label="Trading 212 API key" placeholder="API key" value={key} onChange={(e) => setKey(e.target.value)} />
          <input className="field" type="password" autoComplete="off" aria-label="Trading 212 API secret" placeholder="API secret" value={secret} onChange={(e) => setSecret(e.target.value)} />
        </div>
        <div className="set-row">
          <select className="field" aria-label="Trading 212 account" value={st.keys.t212Env} onChange={(e) => void api.setKeys({ t212Env: e.target.value }).then(load)}>
            <option value="live">Live account</option>
            <option value="demo">Practice account</option>
          </select>
          <button className="btn" disabled={!key.trim()} onClick={() => void save('t212', { t212Key: key, t212Secret: secret })}>Save</button>
          {st.keys.t212 && <button className="btn btn-quiet" disabled={busy === 't212'} onClick={() => void test('t212')}>Test</button>}
          {st.keys.t212 && <button className="btn btn-quiet" onClick={() => void save('t212', { t212Key: '', t212Secret: '' }, false)}>Remove</button>}
        </div>
        {note.t212 && <span className="set-note" role="status">{note.t212}</span>}
      </div>

      <Finnhub />

      <div className="set-field">
        <span className="lbl">Morning brief</span>
        <label className="set-check">
          <input type="checkbox" checked={b.enabled} onChange={(e) => void saveBrief({ ...b, enabled: e.target.checked })} />
          Run the brief on a schedule (holdings, overnight moves, their news and the day's macro)
        </label>
        {b.enabled && (
          <>
            <div className="set-row" role="group" aria-label="Brief days">
              {DAYS.map(([d, name]) => (
                <label key={d} className="set-check">
                  <input type="checkbox" checked={days.includes(d)} onChange={(e) => void saveBrief({ ...b, days: e.target.checked ? [...days, d] : days.filter((x) => x !== d) })} />
                  {name}
                </label>
              ))}
            </div>
            <div className="set-row">
              <input className="field" type="time" aria-label="Brief time" value={b.time} onChange={(e) => void saveBrief({ ...b, time: e.target.value })} />
              <input className="field" aria-label="Time zone" placeholder={`Time zone (default ${st.zone})`} defaultValue={b.timeZone} onBlur={(e) => e.target.value.trim() !== b.timeZone && void saveBrief({ ...b, timeZone: e.target.value.trim() })} />
            </div>
          </>
        )}
        <label className="set-check">
          <input type="checkbox" checked={b.speak} onChange={(e) => void saveBrief({ ...b, speak: e.target.checked })} />
          Say the summary aloud (off: text only); the full brief goes in the inbox
        </label>
        <label className="set-check">
          <input type="checkbox" checked={b.weekly !== false} onChange={(e) => void saveBrief({ ...b, weekly: e.target.checked })} />
          Weekly recap, with suggested rule changes to approve
        </label>
        <div className="set-row">
          <select className="field" aria-label="Recap day" value={b.recapDay ?? 6} disabled={b.weekly === false} onChange={(e) => void saveBrief({ ...b, recapDay: Number(e.target.value) })}>
            {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((n, i) => (
              <option key={n} value={i}>Recap on {n}</option>
            ))}
          </select>
        </div>
        {b.enabled && (
          <label className="set-check">
            <input type="checkbox" checked={!!b.wake} onChange={(e) => void saveBrief({ ...b, wake: e.target.checked })} />
            Wake the PC from sleep five minutes before (Windows wake timers must be allowed in power options)
          </label>
        )}
        <div className="set-row">
          <button className="btn btn-primary" disabled={!st.keys.t212} title={st.keys.t212 ? 'Writes today’s brief now' : 'Connect Trading 212 first'} onClick={() => void api.runBrief().then((t) => say('brief', t))}>Run the brief now</button>
          <button className="btn" disabled={!running} title={running ? 'Jarvis asks what you want from the brief and writes the rules' : 'Start Jarvis first'} onClick={() => void api.briefSetup().then((t) => say('brief', t))}>Set up my brief</button>
          <button className="btn btn-quiet" onClick={() => void api.openBriefRules()}>Open the rules</button>
        </div>
        <span className="set-note">Change the rules by telling Jarvis (“always dig into anything down more than 3%”), or edit the file.</span>
        <span className="set-note" role="status">{note.brief || (st.keys.t212 ? (b.enabled ? 'If Jarvis was not running when the brief was due, it catches up when Jarvis next starts, until noon; after that it waits in the inbox for a yes.' : 'The brief runs when you ask: press Run the brief now, or ask Jarvis.') : 'The scheduled brief needs a Trading 212 key: save one above, then press “Set up my brief” and tell Jarvis what you want from it.')}</span>
      </div>

      {st.reserve && (
        <div className="set-field">
          <span className="lbl">Usage reserve line</span>
          <span className="set-note">A set line is where leads should have stopped; winding down starts before it, or at the point you set below (1 up to the line; empty means the line). A line is a whole number from 50 to 98. An empty window uses the learned line; to return a set window to it, press Clear.</span>
          {([['fivePct', 'fiveWindPct', '5-hour', st.reserve.five], ['weekPct', 'weekWindPct', 'Weekly', st.reserve.week]] as const).map(([k, wk, name, r]) => {
            const value = draft[k] ?? (r.set === null ? '' : String(r.set))
            const wind = draft[wk] ?? (r.windSet === null ? '' : String(r.windSet))
            return (
              <div key={k} className="set-field">
                <div className="set-row">
                  <input className="field" type="number" min={50} max={98} step={1} aria-label={`${name} reserve line, percent`} placeholder={`${name} line, %`} value={value} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))} />
                  <button className="btn" disabled={!value.trim()} onClick={() => void saveReserve(k, Number(value))}>Save</button>
                  {r.set !== null && <button className="btn btn-quiet" onClick={() => void saveReserve(k, null)}>Clear</button>}
                </div>
                <div className="set-row">
                  <input className="field" type="number" min={1} max={r.line} step={1} aria-label={`${name} wind-down point, percent`} placeholder={`Wind down from, % (${r.line})`} value={wind} onChange={(e) => setDraft((d) => ({ ...d, [wk]: e.target.value }))} />
                  <button className="btn" disabled={!wind.trim()} onClick={() => void saveReserve(wk, Number(wind))}>Save</button>
                  {r.windSet !== null && <button className="btn btn-quiet" onClick={() => void saveReserve(wk, null)}>Clear</button>}
                </div>
                <span className="set-note">
                  {name}: {r.set !== null ? `set: ${r.line}%` : r.learned ? `learned: ${r.line}%` : `the default ${r.line}%, because there are not yet enough usage readings to learn how many tokens make 1% of this window`}. Winding down starts at {r.soft}%{r.windSet !== null ? ' (set)' : ''}.
                </span>
              </div>
            )
          })}
          {note.reserve && <span className="set-note" role="status">{note.reserve}</span>}
        </div>
      )}

      {w && ws && (
        <div className="set-field">
          <span className="lbl">Trump post alerts {w.enabled ? '· on' : '· off'}</span>
          <label className="set-check">
            <input type="checkbox" checked={w.enabled} onChange={(e) => void saveWatch({ ...w, enabled: e.target.checked })} />
            Watch his Truth Social posts while Jarvis is open; a short model check on each new one, and only those that matter are said and filed in the inbox
          </label>
          <div className="set-row">
            <input className="field" type="time" aria-label="Quiet hours start" value={w.quietStart} onChange={(e) => e.target.value && void saveWatch({ ...w, quietStart: e.target.value })} />
            <input className="field" type="time" aria-label="Quiet hours end" value={w.quietEnd} onChange={(e) => e.target.value && void saveWatch({ ...w, quietEnd: e.target.value })} />
            <input className="field" type="number" min={1} max={500} aria-label="Daily cap on model checks" value={w.dailyCap} onChange={(e) => Number(e.target.value) >= 1 && void saveWatch({ ...w, dailyCap: Math.floor(Number(e.target.value)) })} />
          </div>
          <span className="set-note">Start and end of quiet hours (local; posts are still filed in the inbox, just not said aloud), then the most model checks a day.</span>
          <span className="set-note" role="status">
            {w.enabled ? 'On' : 'Off'} · last checked {at(ws.lastChecked)} · {ws.lastError ? `last error: ${ws.lastError}` : 'no error'} · checks today {ws.callsToday} of {ws.cap}{ws.quiet ? ' · quiet hours now' : ''}
          </span>
          {note.watch && <span className="set-note" role="status">{note.watch}</span>}
        </div>
      )}
    </>
  )
}
