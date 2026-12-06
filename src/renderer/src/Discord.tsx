// Settings, Discord: Jarvis's own bot messages the user directly. The token goes straight to the main process, which
// keeps it encrypted in the data folder; this window only learns whether one is set.
import { useEffect, useState } from 'react'
import { api, type DiscordState } from './api'

const statusLine = (s: DiscordState['status']): string => {
  if (s.state === 'ready') return `Ready: connected as ${s.bot ?? 'your bot'}.`
  return s.reason
}

const pinLine = (p: DiscordState['pin']): string => {
  if (!p.set) return 'No PIN is set.'
  if (p.off) return 'Off after too many wrong tries: set the PIN again.'
  if (p.locked && p.lockedUntil) return `Locked until ${new Date(p.lockedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} after wrong tries.`
  return 'A PIN is set.'
}

export function Discord() {
  const [st, setSt] = useState<DiscordState | null>(null)
  const [token, setToken] = useState('')
  const [replacing, setReplacing] = useState(false)
  const [pinText, setPinText] = useState('')
  const [pinReplacing, setPinReplacing] = useState(false)
  const [userId, setUserId] = useState('')
  const [note, setNote] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const load = (): void =>
    void api.discord().then((s) => {
      setSt(s)
      setUserId((u) => u || s.userId)
    })
  useEffect(load, [])
  const say = (k: string, t: string): void => setNote((n) => ({ ...n, [k]: t }))

  async function saveToken(): Promise<void> {
    const t = token
    setToken('')
    const errs = await api.discordSetToken(t)
    if (errs.length) return say('token', errs.join(' '))
    setReplacing(false)
    say('token', 'Saved.')
    load()
  }
  async function removeToken(): Promise<void> {
    await api.discordRemoveToken()
    setReplacing(false)
    say('token', 'Removed.')
    load()
  }
  async function savePin(): Promise<void> {
    const t = pinText
    setPinText('')
    const errs = await api.discordSetPin(t)
    if (errs.length) return say('pin', errs.join(' '))
    setPinReplacing(false)
    say('pin', 'Saved.')
    load()
  }
  async function removePin(): Promise<void> {
    await api.discordRemovePin()
    setPinReplacing(false)
    say('pin', 'Removed.')
    load()
  }
  async function save(change: { userId: string; enabled: boolean }, k: string): Promise<void> {
    const errs = await api.discordSet(change)
    if (errs.length) say(k, `Not saved: ${errs.join(', ')}.`)
    else say(k, 'Saved.')
    load()
  }
  async function test(): Promise<void> {
    setBusy(true)
    say('test', 'Sending…')
    say('test', await api.discordTest())
    setBusy(false)
    load()
  }
  if (!st) return null
  const setUp = st.tokenSet && st.userId !== ''

  return (
    <>
      <span className="set-note">Jarvis’s own bot sends you a direct message when something needs you, a task finishes, or you come back to an away report. Messages pass through Discord’s servers, so they hold no code, file contents or keys.</span>

      <div className="set-field">
        <span className="lbl">Bot token {st.tokenSet ? '· set' : '· not set'}</span>
        <span className="set-note">From your bot’s page in the Discord developer portal. This window only learns whether one is set.</span>
        {st.tokenSet && !replacing ? (
          <>
            <span className="set-note">A token is set.</span>
            <div className="set-row">
              <button className="btn" onClick={() => setReplacing(true)}>Replace</button>
              <button className="btn btn-quiet" onClick={() => void removeToken()}>Remove</button>
            </div>
          </>
        ) : (
          <div className="set-row">
            <input className="field" type="password" autoComplete="off" spellCheck={false} aria-label="Discord bot token" placeholder="Paste the bot token" value={token} onChange={(e) => setToken(e.target.value)} />
            <button className="btn" disabled={!token.trim()} onClick={() => void saveToken()}>Save</button>
            {replacing && <button className="btn btn-quiet" onClick={() => { setToken(''); setReplacing(false) }}>Cancel</button>}
          </div>
        )}
        {note.token && <span className="set-note" role="status">{note.token}</span>}
      </div>

      <div className="set-field">
        <span className="lbl">PIN for approvals by message {st.pin.set ? '· set' : '· not set'}</span>
        <span className="set-note">6 to 12 digits. Message the bot 'help' for commands. Approvals need your PIN.</span>
        {st.pin.set && !pinReplacing ? (
          <div className="set-row">
            <button className="btn" onClick={() => setPinReplacing(true)}>Replace</button>
            <button className="btn btn-quiet" onClick={() => void removePin()}>Remove</button>
          </div>
        ) : (
          <div className="set-row">
            <input className="field" type="password" inputMode="numeric" autoComplete="off" spellCheck={false} aria-label="PIN for approvals by message" placeholder="6 to 12 digits" value={pinText} onChange={(e) => setPinText(e.target.value)} />
            <button className="btn" disabled={!/^\d{6,12}$/.test(pinText.trim())} onClick={() => void savePin()}>Save</button>
            {pinReplacing && <button className="btn btn-quiet" onClick={() => { setPinText(''); setPinReplacing(false) }}>Cancel</button>}
          </div>
        )}
        <span className="set-note" role="status">{pinLine(st.pin)}</span>
        {note.pin && <span className="set-note" role="status">{note.pin}</span>}
      </div>

      <div className="set-field">
        <span className="lbl">Allowed user ID</span>
        <span className="set-note">Your own Discord user ID. Only this account is messaged (and, later, may command Jarvis).</span>
        <div className="set-row">
          <input className="field" inputMode="numeric" autoComplete="off" spellCheck={false} aria-label="Discord user ID" placeholder="Your user ID" value={userId} onChange={(e) => setUserId(e.target.value)} />
          <button className="btn" disabled={userId.trim() === st.userId} onClick={() => void save({ userId: userId.trim(), enabled: st.enabled }, 'user')}>Save</button>
        </div>
        {note.user && <span className="set-note" role="status">{note.user}</span>}
      </div>

      <div className="set-field">
        <label className="set-check">
          <input type="checkbox" checked={st.enabled} onChange={(e) => void save({ userId: st.userId, enabled: e.target.checked }, 'enabled')} />
          Send me Discord messages
        </label>
        <div className="set-row">
          <button className="btn" disabled={busy} onClick={() => void test()}>Send test message</button>
        </div>
        {note.enabled && <span className="set-note" role="status">{note.enabled}</span>}
        {note.test && <span className="set-note" role="status">{note.test}</span>}
        {setUp ? (
          <>
            <span className="set-note" role="status">{statusLine(st.status)}</span>
            <span className="set-note" role="status">{st.listening.state === 'ready' ? 'Replies: listening' : `Replies: not listening. ${st.listening.reason}`}</span>
          </>
        ) : (
          <span className="set-note" role="status">Not set up: save your bot token and your user ID above, press “Send test message”, then switch on “Send me Discord messages”.</span>
        )}
      </div>
    </>
  )
}
