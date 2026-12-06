// Window entry: first-run setup when there is no profile yet, otherwise the Jarvis screen.
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { api, type Boot, type Model, type ProfileForm, type Voice } from './api'
import { App } from './App'
import { Extras, Page, ThisPc, TrustStep } from './SetupSteps'
import { hasVault, pickVault, VaultList } from './Vaults'
import './styles.css'

/** First run: nothing personal is in the app itself, so it asks who it is working for. */
function Setup({ badProfile, done }: { badProfile: boolean; done: () => void }) {
  const [form, setForm] = useState<ProfileForm | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [pcOk, setPcOk] = useState(false)
  const [saving, setSaving] = useState(false)
  /** What could not be checked in a setup that was saved: read before going on. */
  const [warnings, setWarnings] = useState<string[]>([])
  // A new user starts on Sonnet, which every Claude plan includes.
  useEffect(() => void api.setupDefaults().then((d) => setForm({ ...d, directorModel: 'sonnet', leadModel: 'sonnet' })), [])
  if (!form) return null
  const set = (patch: Partial<ProfileForm>): void => setForm((f) => f && { ...f, ...patch })
  const browseProjects = async (): Promise<void> => {
    const dir = await api.pickFolder()
    if (dir) set({ projectsRoot: dir })
  }
  if (warnings.length)
    return (
      <Page>
        <p className="setup-text" role="alert">Your setup is saved, but Jarvis could not check every model.</p>
        {warnings.map((w) => <p key={w} className="setup-text">{w}</p>)}
        <button type="button" className="btn btn-primary" onClick={done}>Continue</button>
      </Page>
    )
  return (
    <div className="jv">
      <div className="setup">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            setSaving(true)
            setErrors([])
            void api.setup(form).then((r) => {
              setSaving(false)
              if (r.errors.length) setErrors(r.errors)
              else if (r.warnings.length) setWarnings(r.warnings)
              else done()
            })
          }}
        >
          <span className="wordmark">JARVIS</span>
          <p className="setup-text">Jarvis runs on your own Claude subscription through the Claude Code CLI on this PC. It uses no paid API and needs no Claude API key.</p>
          <p className="setup-text">A few things so Jarvis can work for you. They stay on this computer.</p>
          {badProfile && <p className="setup-text" role="alert">Your earlier profile.json could not be used. Saving here keeps a copy of it as profile.json.bak.</p>}
          <ThisPc result={setPcOk} />
          <label>What should Jarvis call you?<input className="field" autoFocus value={form.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label>
            Where are your projects? The folder is made if it is missing.
            <span className="browse-row">
              <input className="field" value={form.projectsRoot} onChange={(e) => set({ projectsRoot: e.target.value })} />
              <button type="button" className="btn" onClick={() => void browseProjects()}>Browse</button>
            </span>
          </label>
          <MapStep form={form} set={set} />
          <VaultStep form={form} set={set} />
          <VoiceStep form={form} set={set} />
          <ModelStep form={form} set={set} />
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1 }}>Active from (hour)<input className="field" type="number" min={0} max={23} value={form.activeHours[0]} onChange={(e) => set({ activeHours: [Number(e.target.value), form.activeHours[1]] })} /></label>
            <label style={{ flex: 1 }}>Until (hour)<input className="field" type="number" min={1} max={24} value={form.activeHours[1]} onChange={(e) => set({ activeHours: [form.activeHours[0], Number(e.target.value)] })} /></label>
          </div>
          {errors.length > 0 && <p role="alert" style={{ margin: 0, color: '#fbbf24' }}>Please give {errors.join(', ')}.</p>}
          {!pcOk && <p className="setup-text">Saving is possible once every “This PC” check passes.</p>}
          <p className="setup-text">The morning brief is off until you turn it on in Settings, Connectors.</p>
          {saving && <p className="setup-text" role="status">Checking the models. This can take a minute.</p>}
          <button className="btn btn-primary" type="submit" disabled={!pcOk || saving}>{saving ? 'Checking models…' : 'Save and continue'}</button>
        </form>
      </div>
    </div>
  )
}

/** Notes folders besides the project map, each read only or read and write. */
function VaultStep({ form, set }: { form: ProfileForm; set: (patch: Partial<ProfileForm>) => void }) {
  const [known, setKnown] = useState<string[]>([])
  useEffect(() => void api.vaults().then(setKnown), [])
  const vaults = form.vaults ?? []
  return (
    <fieldset className="mapstep">
      <legend>Other vaults Jarvis may use (optional)</legend>
      <span className="set-note">Read only: Jarvis can read the notes but never create, change, move or delete anything there.</span>
      <VaultList vaults={vaults} change={(next) => set({ vaults: next })} />
      {known.filter((k) => !hasVault(vaults, k)).map((k) => (
        <button key={k} type="button" className="btn btn-quiet setup-folder" onClick={() => set({ vaults: [...vaults, { path: k, access: 'read' }] })}>Add {k}</button>
      ))}
      <button type="button" className="btn" onClick={() => void pickVault(vaults).then((next) => next && set({ vaults: next }))}>Add another folder</button>
    </fieldset>
  )
}

function VoiceStep({ form, set }: { form: ProfileForm; set: (patch: Partial<ProfileForm>) => void }) {
  const [voices, setVoices] = useState<Voice[]>([])
  const [usual, setUsual] = useState('')
  useEffect(() => {
    void api.voices().then((v) => {
      setVoices(v.voices.filter((x) => x.ready))
      setUsual(v.chosen)
    })
  }, [])
  return (
    <label>
      Which voice should Jarvis speak with?
      <select className="field" value={form.voice || usual} onChange={(e) => set({ voice: e.target.value })}>
        {voices.map((v) => <option key={v.id} value={v.id}>{v.label}: {v.note}</option>)}
      </select>
    </label>
  )
}

/** The models Jarvis and its project leads start on; both can be changed later in Settings. */
function ModelStep({ form, set }: { form: ProfileForm; set: (patch: Partial<ProfileForm>) => void }) {
  const [models, setModels] = useState<Model[]>([])
  useEffect(() => void api.models().then((m) => setModels(m.models)), [])
  const noteFor = (id: string): string => models.find((m) => m.id === id)?.note ?? ''
  const options = (list: Model[]) => list.map((m) => <option key={m.id} value={m.id}>{m.label}{m.id === 'sonnet' ? ' (default)' : ''}</option>)
  return (
    <fieldset className="mapstep">
      <legend>Which Claude models?</legend>
      <span className="set-note">Fable and Auto need a Claude plan that includes Fable. Setup sends one tiny message to check the chosen models.</span>
      <label>
        Jarvis (the Director)
        <select className="field" value={form.directorModel} onChange={(e) => set({ directorModel: e.target.value })}>{options(models)}</select>
        <span className="set-note">{noteFor(form.directorModel)}</span>
      </label>
      <label>
        Project leads, by default
        <select className="field" value={form.leadModel} onChange={(e) => set({ leadModel: e.target.value })}>{options(models.filter((m) => m.id !== 'auto'))}</select>
        <span className="set-note">{noteFor(form.leadModel)}</span>
      </label>
    </fieldset>
  )
}

const sep = (dir: string): string => (dir.includes('/') && !dir.includes('\\') ? '/' : '\\')

/** The project map: Jarvis keeps one short note per project. Obsidian is optional; a plain folder works the same. */
function MapStep({ form, set }: { form: ProfileForm; set: (patch: Partial<ProfileForm>) => void }) {
  const [vaults, setVaults] = useState<string[]>([])
  const [plain] = useState(form.mapDir)
  const [choice, setChoice] = useState<'existing' | 'new' | 'folder'>('folder')
  const [vault, setVault] = useState('')
  const [fresh, setFresh] = useState('')
  useEffect(() => {
    void api.vaults().then((v) => {
      setVaults(v)
      // Offered, not chosen: a vault the user has may hold other things (a business's records, say).
      if (v.length) setVault(v[0])
    })
    // Runs once: the first vault is the suggestion.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  function pick(c: 'existing' | 'new' | 'folder', dir = c === 'existing' ? vault : c === 'new' ? fresh : plain): void {
    setChoice(c)
    if (c === 'existing') {
      setVault(dir)
      set({ mapKind: 'obsidian', mapDir: dir ? `${dir}${sep(dir)}Jarvis` : '' })
    } else if (c === 'new') {
      setFresh(dir)
      set({ mapKind: 'obsidian', mapDir: dir })
    } else set({ mapKind: 'folder', mapDir: dir })
  }
  const browse = async (c: 'existing' | 'new' | 'folder'): Promise<void> => {
    const dir = await api.pickFolder()
    if (dir) pick(c, dir)
  }
  return (
    <fieldset className="mapstep">
      <legend>Use Obsidian for the project map?</legend>
      <p className="small" style={{ margin: 0, lineHeight: 1.5 }}>
        Jarvis keeps one short note per project: what it is, where it lives, its tools, its state and its key commands.
        Jarvis and its project sessions read the note instead of re-reading the code, which is faster and saves your plan limits.
        In Obsidian you can browse, link and edit the notes yourself. Without it they are plain Markdown files in a folder.
      </p>
      {vaults.length > 0 && (
        <label className="radio">
          <input type="radio" name="map" checked={choice === 'existing'} onChange={() => pick('existing', vault || vaults[0])} />
          <span>Add it to a vault I have, in a folder called Jarvis</span>
        </label>
      )}
      {choice === 'existing' && (
        <select className="field" value={vault} onChange={(e) => pick('existing', e.target.value)}>
          {vaults.map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
      )}
      <label className="radio">
        <input type="radio" name="map" checked={choice === 'new'} onChange={() => void browse('new')} />
        <span>Make a new vault just for Jarvis</span>
      </label>
      {choice === 'new' && (
        <div className="row">
          <input className="field" value={fresh} placeholder="Choose an empty folder" onChange={(e) => pick('new', e.target.value)} />
          <button type="button" className="btn" onClick={() => void browse('new')}>Choose</button>
        </div>
      )}
      {choice === 'new' && <span className="small">Afterwards, in Obsidian choose Open folder as vault and pick this folder.</span>}
      <label className="radio">
        <input type="radio" name="map" checked={choice === 'folder'} onChange={() => pick('folder', plain)} />
        <span>No Obsidian: a plain folder</span>
      </label>
      {choice === 'folder' && (
        <div className="row">
          <input className="field" value={form.mapDir} onChange={(e) => pick('folder', e.target.value)} />
          <button type="button" className="btn" onClick={() => void browse('folder')}>Choose</button>
        </div>
      )}
    </fieldset>
  )
}

function Root() {
  const [boot, setBoot] = useState<Boot | null>(null)
  /** The steps after a first save; null once they are over, or when there was no setup. */
  const [after, setAfter] = useState<'trust' | 'extras' | null>(null)
  useEffect(() => void api.boot().then(setBoot), [])
  if (!boot) return null
  if (boot.stage === 'setup') return <Setup badProfile={boot.badProfile} done={() => void api.boot().then((b) => { setAfter('trust'); setBoot(b) })} />
  if (boot.stage === 'blocked')
    return (
      <Page>
        <p className="setup-text" role="alert">Jarvis has not started any session. Its safety checks run with Node.js, so it waits until Node.js 24.2 or later works on this PC.</p>
        <ThisPc before={() => api.bootRetry().then(setBoot)} />
      </Page>
    )
  if (boot.stage === 'failed')
    return (
      <Page>
        <p className="setup-text" role="alert">Jarvis could not start. Put right what is named below, then close Jarvis and open it again.</p>
        <code className="pre setup-folder">{boot.message}</code>
      </Page>
    )
  if (after === 'trust') return <TrustStep done={() => setAfter('extras')} />
  if (after === 'extras') return <Extras done={() => setAfter(null)} />
  return <App />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>
)
