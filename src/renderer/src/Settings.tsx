// Settings pop-up, in collapsible groups: sound in and out side by side with their tests, Jarvis's voice,
// conversation, models, projects and vaults, and starting or stopping Jarvis.
import { useEffect, useRef, useState } from 'react'
import { api, type Model, type Vault, type Voice } from './api'
import { Icon } from './icons'
import { Connectors } from './Connectors'
import { Discord } from './Discord'
import { pickVault, VaultList } from './Vaults'
import { startConversation } from './convo'
import { TURN_PAUSE_KEY, turnPauseMs } from './turns'
import { chooseInput, chooseOutput, chosenInput, chosenOutput, devices, micProblem, play, record, soundLevel, type Device } from './audio'

const SAMPLE = 'Good evening. All projects are running smoothly, and nothing needs your attention.'

/** Records `ms` of the chosen mic and returns what Whisper heard; also used by scripts/mic-check.mjs. */
export async function testMic(ms: number): Promise<{ text?: string; error?: string; peak: number; seconds: number }> {
  let stop
  try {
    stop = await record()
  } catch (e) {
    return { error: micProblem(e), peak: 0, seconds: 0 }
  }
  await new Promise((r) => setTimeout(r, ms))
  const rec = await stop()
  if (rec.peak < 0.02) return { error: 'No sound reached Jarvis from this microphone.', peak: rec.peak, seconds: rec.seconds }
  const r = await api.transcribe(rec.wav)
  return { ...r, peak: rec.peak, seconds: rec.seconds }
}
;(window as unknown as { jarvisMicTest?: typeof testMic }).jarvisMicTest = testMic

/** Runs hands-free listening for `ms` and returns what each detected turn said; used by scripts/convo-check.mjs. */
async function testConvo(ms: number): Promise<string[]> {
  const heard: string[] = []
  const pending: Promise<void>[] = []
  const stop = await startConversation({
    onUtterance: (wav) => pending.push(api.transcribe(wav).then((r) => void heard.push(r.text ?? `error: ${r.error}`))),
    onBargeIn: () => {},
    onSpeaking: () => {},
    jarvisSpeaking: () => false,
    micMuted: () => false
  })
  await new Promise((r) => setTimeout(r, ms))
  stop()
  await Promise.all(pending)
  return heard
}
;(window as unknown as { jarvisConvoTest?: typeof testConvo }).jarvisConvoTest = testConvo

interface SettingsProps {
  whisper: boolean
  running: boolean
  onStart: () => void
  onStop: () => void
  onRestart: () => void
}

export function Settings({ whisper, running, onStart, onStop, onRestart }: SettingsProps) {
  const [reviewNote, setReviewNote] = useState('')
  const [autoStart, setAutoStart] = useState(localStorage.getItem('jarvis.autoStart') !== '0')
  const [inputs, setInputs] = useState<Device[]>([])
  const [outputs, setOutputs] = useState<Device[]>([])
  const [input, setInput] = useState(chosenInput())
  const [output, setOutput] = useState(chosenOutput())
  const [micState, setMicState] = useState<'idle' | 'recording' | 'checking'>('idle')
  const [micResult, setMicResult] = useState('')
  const [speakerResult, setSpeakerResult] = useState('')
  const [voices, setVoices] = useState<Voice[]>([])
  const [voice, setVoice] = useState('')
  const [previewing, setPreviewing] = useState('')
  const [lvl, setLvl] = useState(0)
  const [models, setModels] = useState<Model[]>([])
  const [directorModel, setDirectorModel] = useState('fable')
  const [leadModel, setLeadModel] = useState('sonnet')
  const [runningModel, setRunningModel] = useState<string | null>(null)
  const [modelNote, setModelNote] = useState('')
  const [wake, setWake] = useState(localStorage.getItem('jarvis.wakeWord') === '1')
  const [pause, setPause] = useState(turnPauseMs())
  const [map, setMap] = useState<{ dir: string; kind: 'obsidian' | 'folder' } | null>(null)
  useEffect(() => void api.map().then(setMap), [])
  const [vaults, setVaults] = useState<Vault[]>([])
  const [vaultNote, setVaultNote] = useState('')
  useEffect(() => void api.getVaults().then(setVaults), [])
  const saveVaults = async (next: Vault[]): Promise<void> => {
    const errs = await api.setVaults(next)
    if (errs.length) return setVaultNote(`Not saved: ${errs.join(', ')}.`)
    setVaults(next)
    setVaultNote('Saved. Read-only applies at once; Jarvis mentions the vaults from its next start.')
  }
  const addVault = async (): Promise<void> => {
    const next = await pickVault(vaults)
    if (next) await saveVaults(next)
  }
  const [limits, setLimits] = useState({ leadsPerProject: 2, maxLeads: 4 })
  const [limitNote, setLimitNote] = useState('')
  useEffect(() => void api.getLeadLimits().then(setLimits), [])
  const saveLimits = async (next: { leadsPerProject: number; maxLeads: number }): Promise<void> => {
    const errs = await api.setLeadLimits(next.leadsPerProject, next.maxLeads)
    if (errs.length) return setLimitNote(`Not saved: ${errs.join(', ')}.`)
    setLimits(next)
    setLimitNote('Saved. It applies to the next lead Jarvis starts.')
  }
  const raf = useRef(0)

  const loadDevices = async (): Promise<void> => {
    const d = await devices()
    setInputs(d.inputs)
    setOutputs(d.outputs)
  }

  useEffect(() => {
    void loadDevices()
    void api.models().then((m) => {
      setModels(m.models)
      setDirectorModel(m.director)
      setLeadModel(m.lead)
      setRunningModel(m.running)
    })
    void api.voices().then((v) => {
      setVoices(v.voices)
      setVoice(v.chosen)
    })
    navigator.mediaDevices.addEventListener('devicechange', loadDevices)
    const tick = (): void => {
      setLvl(soundLevel())
      raf.current = requestAnimationFrame(tick)
    }
    raf.current = requestAnimationFrame(tick)
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', loadDevices)
      cancelAnimationFrame(raf.current)
    }
  }, [])

  async function saveModels(director: string, lead: string): Promise<void> {
    const errors = await api.setModels(director, lead)
    if (errors.length) return setModelNote(`Not saved: ${errors.join(', ')}.`)
    setDirectorModel(director)
    setLeadModel(lead)
    setModelNote(runningModel && runningModel !== director ? 'Saved. The Director changes model the next time you start Jarvis.' : 'Saved.')
  }

  const noteFor = (id: string): string => models.find((m) => m.id === id)?.note ?? ''

  async function runMicTest(): Promise<void> {
    setMicResult('')
    setMicState('recording')
    const timer = setTimeout(() => setMicState('checking'), 4000)
    const r = await testMic(4000)
    clearTimeout(timer)
    setMicState('idle')
    void loadDevices()
    if (r.error) setMicResult(r.error)
    else setMicResult(r.text ? `Heard: “${r.text}”` : 'Sound came through, but no words were recognised. Try speaking closer to the mic.')
  }

  async function runSpeakerTest(id = voice): Promise<void> {
    setSpeakerResult('')
    setPreviewing(id)
    try {
      await play(await api.speak(SAMPLE, id))
      setSpeakerResult('Played the sample. If you heard nothing, pick another speaker.')
    } catch (e) {
      setSpeakerResult(`Could not play the sample (${(e as Error).message}).`)
    } finally {
      setPreviewing('')
    }
  }

  return (
    <div className="settings">
      <Sec title="Sound" hint="Microphone and speaker" open>
        <div className="sound-grid">
          <div className="sound-col">
            <label className="set-field">
              <span className="lbl">Microphone</span>
              <select className="field" value={input} onChange={(e) => { chooseInput(e.target.value); setInput(e.target.value) }}>
                {inputs.map((d) => <option key={d.id || 'default'} value={d.id}>{d.id ? d.label : `System default${d.label && d.label !== 'Microphone' ? ` (${d.label.replace(/^Default - /, '')})` : ''}`}</option>)}
              </select>
            </label>
            <div className="bar" aria-hidden="true"><div style={{ width: `${Math.round((micState === 'recording' ? lvl : 0) * 100)}%`, background: '#7dd3fc', transition: 'width 60ms linear' }} /></div>
            <button className="btn" disabled={micState !== 'idle' || !whisper} onClick={() => void runMicTest()}>
              {micState === 'recording' ? 'Listening for 4 seconds…' : micState === 'checking' ? 'Checking what was heard…' : 'Test mic'}
            </button>
            <span className="set-note" aria-live="polite">{whisper ? micResult || 'Say a sentence while it listens.' : 'Voice input needs the local Whisper setup (voice/requirements.txt).'}</span>
          </div>
          <div className="sound-col">
            <label className="set-field">
              <span className="lbl">Speaker</span>
              <select className="field" value={output} onChange={(e) => { chooseOutput(e.target.value); setOutput(e.target.value) }}>
                {outputs.map((d) => <option key={d.id || 'default'} value={d.id}>{d.id ? d.label : `System default${d.label && d.label !== 'Speaker' ? ` (${d.label.replace(/^Default - /, '')})` : ''}`}</option>)}
              </select>
            </label>
            <div className="bar" aria-hidden="true" style={{ visibility: 'hidden' }} />
            <button className="btn" disabled={previewing !== ''} onClick={() => void runSpeakerTest()}>Test speaker</button>
            <span className="set-note" aria-live="polite">{speakerResult || 'Plays a short line from Jarvis.'}</span>
          </div>
        </div>
      </Sec>

      <Sec title="Jarvis's voice" hint={voices.find((v) => v.id === voice)?.label ?? ''}>
        {voices.map((v) => (
          <div key={v.id} className="row" style={{ cursor: 'default', borderColor: v.id === voice ? 'rgba(125,211,252,.6)' : undefined }}>
            <label style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
              <input type="radio" name="voice" checked={v.id === voice} disabled={!v.ready} onChange={() => void api.setVoice(v.id).then(() => setVoice(v.id))} />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 15 }}>{v.label}</span>
                <span className="small">{v.ready ? v.note : `${v.note} Not installed yet.`}</span>
              </span>
            </label>
            <button className="btn btn-quiet" disabled={!v.ready || previewing !== ''} onClick={() => void runSpeakerTest(v.id)}>{previewing === v.id ? 'Playing…' : 'Preview'}</button>
          </div>
        ))}
        {voices.some((v) => v.id.startsWith('kokoro:') && !v.ready) && (
          <span className="set-note">To install Kokoro, run voice/setup-voice.ps1 (it installs voice/requirements.txt and downloads voices-v1.0.bin and kokoro-v1.0.int8.onnx into voice/models), then reopen Jarvis.</span>
        )}
      </Sec>

      <Sec title="Conversation" hint={wake ? 'Answers only to “Jarvis”' : 'Answers whenever you talk'}>
        <label className="set-check">
          <input type="checkbox" checked={wake} onChange={(e) => { localStorage.setItem('jarvis.wakeWord', e.target.checked ? '1' : '0'); setWake(e.target.checked) }} />
          Only answer when I say “Jarvis”
        </label>
        <span className="set-note">Useful with other people in the room. After you say “Jarvis”, follow-ups for the next 25 seconds need no name.</span>
        <label className="set-field">
          <span className="lbl">Wait for me to finish</span>
          <select className="field" value={pause} onChange={(e) => { localStorage.setItem(TURN_PAUSE_KEY, e.target.value); setPause(Number(e.target.value)) }}>
            {[2000, 3000, 4000, 5000].map((ms) => <option key={ms} value={ms}>{ms / 1000} seconds{ms === 3000 ? ' (default)' : ''}</option>)}
          </select>
          <span className="set-note">About how long a pause after an unfinished sentence is allowed before Jarvis answers (transcribing adds a little). A finished sentence still gets a quick reply. Applies to the next thing you say.</span>
        </label>
      </Sec>

      <Sec title="Models" hint={`${models.find((m) => m.id === directorModel)?.label ?? directorModel} · leads on ${models.find((m) => m.id === leadModel)?.label ?? leadModel}`}>
        <label className="set-field">
          <span className="lbl">Jarvis (the Director)</span>
          <select className="field" value={directorModel} onChange={(e) => void saveModels(e.target.value, leadModel)}>
            {models.map((m) => <option key={m.id} value={m.id}>{m.label}{m.id === 'auto' ? ' (default)' : ''}</option>)}
          </select>
          <span className="set-note">{noteFor(directorModel)}</span>
        </label>
        <label className="set-field">
          <span className="lbl">Project leads, by default</span>
          <select className="field" value={leadModel} onChange={(e) => void saveModels(directorModel, e.target.value)}>
            {models.filter((m) => m.id !== 'auto').map((m) => <option key={m.id} value={m.id}>{m.label}{m.id === 'sonnet' ? ' (default)' : ''}</option>)}
          </select>
          <span className="set-note">{noteFor(leadModel)} Jarvis can still pick Opus or Haiku for a particular task.</span>
        </label>
        <span className="set-note" aria-live="polite">{modelNote || (runningModel ? `Jarvis is running on ${runningModel}.` : 'Changes apply the next time Jarvis starts.')}</span>
      </Sec>

      <Sec title="Projects and vaults" hint={`${vaults.length} vault${vaults.length === 1 ? '' : 's'}`}>
        {map && (
          <div className="set-field">
            <span className="lbl">Project map</span>
            <span className="set-note" style={{ wordBreak: 'break-all' }}>{map.dir}</span>
            <button className="btn" style={{ alignSelf: 'flex-start' }} onClick={() => void api.openMap()}>{map.kind === 'obsidian' ? 'Open in Obsidian' : 'Open the folder'}</button>
          </div>
        )}
        <div className="set-field">
          <span className="lbl">Vaults Jarvis may use</span>
          <span className="set-note">Read only: Jarvis can read the notes but never create, change, move or delete anything there (project folders inside it stay theirs).</span>
          <VaultList vaults={vaults} change={(next) => void saveVaults(next)} />
          <button className="btn" style={{ alignSelf: 'flex-start' }} onClick={() => void addVault()}>Add a vault</button>
          {vaultNote && <span className="set-note" role="status">{vaultNote}</span>}
        </div>
        <label className="set-field">
          <span className="lbl">Leads at once on one project</span>
          <input className="field" type="number" min={1} step={1} value={limits.leadsPerProject} onChange={(e) => Number(e.target.value) >= 1 && void saveLimits({ ...limits, leadsPerProject: Math.floor(Number(e.target.value)) })} />
          <span className="set-note">Counts the lead in the main checkout. A start above it waits in the queue. Default 2.</span>
        </label>
        <label className="set-field">
          <span className="lbl">Leads at once across all projects</span>
          <input className="field" type="number" min={1} step={1} value={limits.maxLeads} onChange={(e) => Number(e.target.value) >= 1 && void saveLimits({ ...limits, maxLeads: Math.floor(Number(e.target.value)) })} />
          <span className="set-note">A start above it waits in the queue. Default 4.</span>
        </label>
        {limitNote && <span className="set-note" role="status">{limitNote}</span>}
      </Sec>

      <Sec title="Connectors" hint="Garmin, Trading 212, morning brief">
        <Connectors running={running} />
      </Sec>

      <Sec title="Discord" hint="Direct messages from Jarvis's own bot">
        <Discord />
      </Sec>

      <Sec title="Jarvis" hint={running ? 'Running' : 'Stopped'}>
        <label className="set-check">
          <input type="checkbox" checked={autoStart} onChange={(e) => { localStorage.setItem('jarvis.autoStart', e.target.checked ? '1' : '0'); setAutoStart(e.target.checked) }} />
          Start Jarvis when the app opens
        </label>
        <div className="set-row">
          {running ? (
            <>
              <button className="btn" onClick={onRestart}>Restart Jarvis</button>
              <button className="btn btn-quiet" onClick={onStop}>Stop Jarvis</button>
            </>
          ) : (
            <button className="btn btn-primary" onClick={onStart}>Start Jarvis</button>
          )}
        </div>
        <span className="set-note">Stopping ends Jarvis and every project lead it runs. Their progress notes keep where they were.</span>
        <div className="set-field">
          <span className="lbl">Wording review</span>
          <span className="set-note">Once a week Jarvis looks at what you asked, how it worded each task for the leads, and how each task went, and puts suggestions in your inbox.</span>
          <button className="btn" style={{ alignSelf: 'flex-start' }} disabled={!running} onClick={() => void api.reviewWording().then(setReviewNote)}>Review the last week now</button>
          {reviewNote && <span className="set-note" role="status">{reviewNote}</span>}
        </div>
      </Sec>
    </div>
  )
}

/** One collapsible group of settings; its summary line says what is set, so it can stay closed. */
function Sec({ title, hint, open, children }: { title: string; hint?: string; open?: boolean; children: React.ReactNode }) {
  return (
    <details className="set-sec" open={open}>
      <summary>
        <span className="set-title">{title}</span>
        {hint && <span className="set-hint">{hint}</span>}
        <Icon name="chevron" size={16} />
      </summary>
      <div className="set-body">{children}</div>
    </details>
  )
}
