// The Jarvis screen (design/README.md): the particle orb, one line of what Jarvis said, a dock to type or talk,
// a conversation sidebar on the right (with anything Jarvis shows), and pop-ups for the rest.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Inbox } from './Inbox'
import { rich } from './rich'
import { LeadPanel } from './LeadPanel'
import { DonePanel, LimitsPanel, TodoPanel } from './Panels'
import { sessionTodo, todoTitle, todoWhy } from './todoRows'
import { api, type Ev, type ResourceSample, type Session, type State } from './api'
import { micProblem, play, record, soundLevel, stopPlaying, type Recording } from './audio'
import { cue, startConversation, type UtteranceInfo } from './convo'
import { Icon } from './icons'
import { startOrb, type OrbMode } from './orb'
import { isLocal, splitShow } from './show'
import { briefLine } from './briefLine'
import { holdLine } from './holdLine'
import { PlanGuard } from './PlanGuard'
import { Skills } from './Skills'
import { micMutedLabel, phoneLabel, topicLabel, voiceModeLabel, waitingRepliesLabel } from './cornerLabels'
import { fromLabel } from '../../shared/voiceMode.ts'
import { leadTime } from '../../shared/leadTime.ts'
import { classifyTurn, createJoiner, createReplyQueue, firstChunk, isRepeat, NAME, NEXT, turnPauseMs } from './turns'
import { Settings } from './Settings'
import { LoginChip, LoginPanel } from './LoginPanel'
import type { LoginSnapshot } from './api'

type Panel = null | 'sessions' | 'session' | 'waiting' | 'limits' | 'done' | 'todo' | 'settings'
const EMPTY: State = { name: '', sessions: [], questions: [], usage: '', limits: null, done: [], todos: { items: 'n/a: not read yet.', bad: 0 }, conversation: [], whisper: false, topic: null, focus: null, held: 0, plan: null }
const STEPS = ['Starting Jarvis', 'Connecting Remote Control', 'Reading each lead’s progress', 'Ready']
const JARVIS = new Set(['front', 'director'])
const PANEL_MS = 260
/** Said during a conversation, these end it instead of going to Jarvis. */
const STOP_PHRASE = /\b(stop listening|end (the )?conversation|that'?s all|goodbye jarvis|bye jarvis)\b/i
/** A conversation ends itself after this long with nothing said and nothing happening. */
const QUIET_END_MS = 90_000
/** After the user says "Jarvis", follow-ups need no name for this long (wake-word setting). */
const ADDRESSED_MS = 25_000
export const wakeWordOn = (): boolean => localStorage.getItem('jarvis.wakeWord') === '1'

/** A steady colour per project, from its name: the same project always gets the same one. */
const PALETTE = ['#7dd3fc', '#fbbf24', '#a78bfa', '#4ade80', '#f472b6', '#fb923c', '#2dd4bf', '#f87171']
export const projectColour = (name: string): string => {
  let h = 0
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length]
}
const statusText = (s: string): string => ({ working: 'Working', needs: 'Waiting for you', done: 'Done', idle: 'Idle', starting: 'Starting', quiet: 'Quiet' })[s] ?? s
/** 1234567 reads "1.2M", 45200 reads "45k". */
const tok = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
const time = (iso: string): string => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** A lead's time against its estimate, inside its row button (so spans only). The words say what the bar shows. */
function TimeLine({ value }: { value: Session['time'] }) {
  const t = leadTime(value)
  const words = <span className="mono ltime-text"><span className="sr">Time: </span>{'na' in t ? t.na : t.label}</span>
  if ('na' in t) return <span className="ltime">{words}</span>
  const tone = { ok: 'ok', over: 'near', 'over-budget': 'over' }[t.state]
  return (
    <span className="ltime">
      <span className="meter-bar ltime-bar" aria-hidden="true">
        <span className={`meter-fill meter-${tone}`} style={{ width: `${t.fill}%` }} />
        {t.estimateAt !== null && <span className="meter-mark" style={{ left: `${t.estimateAt}%` }} />}
        {t.budgetAt !== null && <span className="meter-mark ltime-budget" style={{ left: `${t.budgetAt}%` }} />}
      </span>
      {words}
    </span>
  )
}

function Visual({ url }: { url: string }) {
  if (isLocal(url)) {
    return (
      <div className="visual">
        <div className="visual-bar"><span className="mono small">{url}</span><a className="small" href={url} target="_blank" rel="noreferrer">Open</a></div>
        {/* A local preview is another origin than this window, so allow-same-origin only lets the page keep its own
            storage and dev-server connection; it cannot reach Jarvis. */}
        {/* oxlint-disable-next-line react/iframe-missing-sandbox */}
        <iframe title={`Preview of ${url}`} src={url} sandbox="allow-scripts allow-same-origin allow-forms" />
      </div>
    )
  }
  return (
    <a className="visual-link" href={url} target="_blank" rel="noreferrer">
      <span className="lbl">Open</span>
      <span style={{ fontSize: 14, wordBreak: 'break-all' }}>{url}</span>
    </a>
  )
}

export function App() {
  const [st, setSt] = useState<State>(EMPTY)
  const [starting, setStarting] = useState(-1)
  const [line, setLine] = useState('')
  const [draft, setDraft] = useState('')
  const [muted, setMuted] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [listening, setListening] = useState(false)
  const [convo, setConvo] = useState(false)
  const [userTalking, setUserTalking] = useState(false)
  const [chatTab, setChatTab] = useState('All')
  const [res, setRes] = useState<ResourceSample | null>(null)
  const focusRef = useRef<string | null>(null)
  focusRef.current = st.focus
  const [micOff, setMicOff] = useState(false)
  const micOffRef = useRef(false)
  micOffRef.current = micOff
  const lastActivity = useRef(0)
  const convoStarting = useRef(false)
  const talkOpening = useRef(false)
  const talkReleased = useRef(false)
  /** The user's turn is on (talking, being transcribed or joined, or push-to-talk held): Jarvis starts no speech. */
  const userBusy = useRef(false)
  const joinerBusy = useRef(false)
  const pttBusy = useRef(false)
  const cancelStart = useRef(false)
  const lastSent = useRef<{ text: string; at: number } | null>(null)
  const transcripts = useRef<Promise<void>>(Promise.resolve())
  const sendRef = useRef<(t: string) => Promise<void>>(async () => {})
  const addressedUntil = useRef(0)
  const [panel, setPanel] = useState<Panel>(null)
  const [closing, setClosing] = useState(false)
  const [chatOpen, setChatOpen] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [inboxAt, setInboxAt] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const chatEnd = useRef<HTMLDivElement>(null)
  const stopRec = useRef<null | (() => Promise<Recording>)>(null)
  const stopConvo = useRef<null | (() => void)>(null)
  const speechSeq = useRef(0)
  const mutedRef = useRef(muted)
  mutedRef.current = muted
  const speakingRef = useRef(false)
  speakingRef.current = speaking

  // One Jarvis to the user: the quick front voice (Auto) or the Director, whichever is running.
  const jarvis = st.sessions.find((s) => s.id === 'front') ?? st.sessions.find((s) => s.id === 'director')
  const on = !!jarvis && starting < 0
  const thinking = st.sessions.some((s) => JARVIS.has(s.id) && s.status === 'working')
  const mode: OrbMode =
    starting >= 0 ? 'starting'
      : !jarvis ? 'off'
        : listening || userTalking ? 'hearing'
          : speaking ? 'speaking'
            : thinking ? 'thinking'
              : convo && !micOff ? 'listening'
                : 'idle'
  const modeRef = useRef(mode)
  modeRef.current = mode

  const refresh = useCallback(async () => setSt(await api.state()), [])

  const [queued, setQueued] = useState(0)
  const [briefSeen, setBriefSeen] = useState(0)
  const sayOneRef = useRef<(text: string) => Promise<boolean>>(async () => false)
  /**
   * Replies waiting their turn to be shown and spoken, one at a time (found live: a lead's report arrived mid-question
   * and replaced it; four leads finishing at once each asked something). After a reply that asks the user something
   * the next one waits for their answer, a timeout or "next". Mute clears the queue; talking over Jarvis only pauses it.
   */
  const replies = useRef(createReplyQueue({ speak: (t) => sayOneRef.current(t), changed: setQueued, held: () => setChatOpen(true) })).current

  /** Joins the pieces of one thought into one turn: the hold runs only while the user is quiet and nothing is being transcribed. */
  const joinerRef = useRef<ReturnType<typeof createJoiner> | null>(null)
  const applyTurn = (): void => {
    const turnOn = joinerBusy.current || pttBusy.current
    if (turnOn === userBusy.current) return
    userBusy.current = turnOn
    replies.userTurn(turnOn)
  }
  const setPtt = (b: boolean): void => {
    pttBusy.current = b
    applyTurn()
  }
  joinerRef.current ??= createJoiner({
    pauseMs: turnPauseMs,
    // Off is applied a tick late: the end of speech and the start of its transcription arrive one after the other.
    busy: (b) => {
      joinerBusy.current = b
      if (b) applyTurn()
      else setTimeout(() => { if (!joinerBusy.current) applyTurn() }, 0)
    },
    held: (text, ids) => {
      setLine(`“${text}…”`)
      api.voiceLog({ kind: 'turn', ids, action: 'held', words: text.split(/\s+/).length })
    },
    send: (text, { parts, ids }) => {
      const words = text.split(/\s+/).length
      if (isRepeat(lastSent.current, text, Date.now())) {
        api.voiceLog({ kind: 'turn', ids, action: 'dropped', why: 'same turn sent a moment ago', parts, words })
        return
      }
      lastSent.current = { text, at: Date.now() }
      api.voiceLog({ kind: 'turn', ids, action: 'sent', parts, words, held: parts > 1 })
      cue('heard')
      setLine(`“${text}”`)
      void sendRef.current(text)
    }
  })
  const joiner = joinerRef.current

  /** Stops the speech being played now; replies still waiting are kept. */
  const quiet = (): void => {
    speechSeq.current++
    stopPlaying()
    setSpeaking(false)
  }
  /** Stops speech now, and drops the replies still waiting. */
  const hush = (): void => {
    replies.clear()
    quiet()
  }

  /** `first`: a reply to the user's own turn goes ahead of the waiting ones. `urgent`: spoken even while one is held for the user. */
  const say = useCallback(async (text: string, opts: { first?: boolean; urgent?: boolean } = {}) => {
    replies.push(text, opts)
  }, [replies])

  const sayOne = async (text: string): Promise<boolean> => {
    const { said, shows } = splitShow(text)
    setLine(said)
    if (shows.length) setChatOpen(true)
    if (mutedRef.current || !said) return false
    let spoken = false
    // Sentence by sentence: the first one plays while the next is rendered. Talking over it or Mute stops the rest.
    const sentences = firstChunk(said.split(/(?<=[.!?])\s+/).filter((x) => x.trim()))
    const mine = ++speechSeq.current
    try {
      let next = api.speak(sentences[0])
      for (let i = 0; i < sentences.length; i++) {
        const wav = await next
        if (i + 1 < sentences.length) next = api.speak(sentences[i + 1])
        // The user started their turn while this was rendering: do not play it (the line stays on screen).
        if (mine !== speechSeq.current || mutedRef.current || userBusy.current) return spoken
        setSpeaking(true)
        spoken = true
        await play(wav)
      }
    } catch {
      /* the line is on screen; a voice failure must not lose it */
    } finally {
      if (mine === speechSeq.current) setSpeaking(false)
    }
    return spoken
  }
  sayOneRef.current = sayOne

  useEffect(() => {
    void refresh()
    const off = api.onEvent((e: Ev) => {
      // A reply going to the phone is shown here but not spoken.
      if (e.kind === 'reply') {
        if (e.silent) setLine(splitShow(e.text).said)
        else void say(e.text, { first: e.origin === 'desk', urgent: e.urgent === true })
      }
      // A gentle pop-up for something new, but not while the user is on a project.
      if (e.kind === 'question' && !focusRef.current) setToast('New in your inbox')
      if (e.kind === 'resources') {
        setRes(e.sample)
        return
      }
      if (e.kind === 'topic') void refresh()
      void refresh()
    })
    const t = setInterval(() => void refresh(), 10_000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [refresh, say])

  // While held the readings are asked for as often as they are taken, and dropped if they stop being renewed.
  const held = st.resources?.held === true
  useEffect(() => {
    if (!held) return
    const again = (): void => void refresh()
    const t = setInterval(again, 2000)
    document.addEventListener('visibilitychange', again)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', again)
    }
  }, [held, refresh])
  const [readingsCurrent, setReadingsCurrent] = useState(false)
  useEffect(() => {
    setReadingsCurrent(true)
    const t = setTimeout(() => setReadingsCurrent(false), 5000)
    return () => clearTimeout(t)
  }, [st.resources])
  const holdText = holdLine(st.resources, readingsCurrent)

  useEffect(() => (canvas.current ? startOrb(canvas.current, () => ({ mode: modeRef.current, level: soundLevel() })) : undefined), [])
  // Braces matter: Chromium's scrollIntoView now returns a promise, and an effect must return nothing or a cleanup.
  useEffect(() => {
    void chatEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [st.conversation.length, chatOpen])

  // Conversation mode ends with Jarvis.
  useEffect(() => {
    if (!jarvis && stopConvo.current) {
      stopConvo.current()
      stopConvo.current = null
      setConvo(false)
    }
  }, [jarvis])

  async function start(): Promise<void> {
    setStarting(0)
    const why = await api.start()
    if (why) {
      setStarting(-1)
      setLine(why)
      return
    }
    for (let i = 1; i < STEPS.length; i++) {
      await new Promise((r) => setTimeout(r, 1100))
      setStarting(i)
    }
    await new Promise((r) => setTimeout(r, 700))
    setStarting(-1)
    void refresh()
    setLine(`Ready${st.name ? `, ${st.name}` : ''}. Tap me to talk.`)
  }

  async function stop(): Promise<void> {
    endConvo()
    hush()
    await api.stop()
    setLine('')
    void refresh()
  }

  async function restart(): Promise<void> {
    await stop()
    await new Promise((r) => setTimeout(r, 1500))
    await start()
  }

  // Jarvis starts by itself when the app opens (Settings can turn that off), so there is no power button to find.
  const autoStarted = useRef(false)
  useEffect(() => {
    if (autoStarted.current || !st.name || jarvis || starting >= 0) return
    autoStarted.current = true
    if (st.autoStart !== false && localStorage.getItem('jarvis.autoStart') !== '0') void start()
    // Runs once, after the first state arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.name])

  sendRef.current = send
  async function send(text: string): Promise<void> {
    const t = text.trim()
    if (!t || !on) return setPtt(false)
    // The user's turn ends any question being spoken; Jarvis's reply to it goes before the replies still waiting.
    quiet()
    replies.answered()
    setPtt(false) // answered first, so the reply to this turn goes ahead of anything that arrived meanwhile
    // "Ask the Director" goes straight to the Director, even in Auto.
    await (classifyTurn(t).kind === 'director' ? api.tell(t, { to: 'director' }) : api.tell(t))
    void refresh()
  }

  async function heard(wav: ArrayBuffer, inConvo = false, info?: UtteranceInfo): Promise<void> {
    if (!inConvo) setLine('…')
    const r = await api.transcribe(wav)
    const id = info?.id ?? 0
    const ignore = (why: string): void => {
      joiner.nothing()
      api.voiceLog({ kind: 'turn', ids: [id], action: 'ignored', why })
    }
    if (r.error || !r.text) {
      if (!inConvo) setLine(r.error ? `I could not hear that (${r.error}).` : 'I did not catch any words.')
      else ignore(r.error ? 'could not transcribe' : 'no words')
      return
    }
    // Decided free in code before any model sees the turn: noise is never sent; "stop talking" only silences speech here.
    const kind = classifyTurn(r.text).kind
    if (kind === 'noise') {
      setLine(`Heard “${r.text}”, ignored (not speech).`)
      ignore('non-speech')
      return
    }
    // Only while Jarvis is talking or has replies waiting: otherwise a bare "stop" may be an answer, and is sent.
    if (kind === 'stop-talking' && (speakingRef.current || replies.size() > 0)) {
      // Not the end of the conversation: the current reply stops and the rest keep waiting.
      quiet()
      replies.pause()
      setLine(`Heard “${r.text}”, stopped talking.`)
      ignore('stop talking')
      return
    }
    if (inConvo) {
      lastActivity.current = Date.now()
      const words = r.text.split(/\s+/).length
      if (words <= 6 && STOP_PHRASE.test(r.text)) {
        ignore('stop phrase')
        return endConvo('Conversation ended.')
      }
      // "Next" lets the next waiting reply through; said at any other time it is just a word for Jarvis.
      if (words <= 3 && NEXT.test(r.text) && replies.size() > 0 && !joiner.waiting()) {
        ignore('next')
        quiet()
        replies.next()
        return
      }
      // With the wake word on, only speech that names Jarvis (or follows soon after) is for Jarvis.
      if (wakeWordOn()) {
        if (NAME.test(r.text)) addressedUntil.current = Date.now() + ADDRESSED_MS
        else if (Date.now() > addressedUntil.current && !joiner.waiting()) {
          setLine(`Heard “${r.text}”, not for me (no “Jarvis”).`)
          ignore('not addressed to Jarvis')
          return
        } else addressedUntil.current = Date.now() + ADDRESSED_MS
      }
      // Joined to the fragments before it; sent once the user has been quiet for the hold that suits how it ends.
      joiner.text(r.text, id, info?.capped ?? false)
      return
    }
    setLine(`“${r.text}”`)
    await send(r.text)
  }

  /** Hands-free: tap the orb once and talk; a short silence ends each turn. */
  /**
   * Starting takes a moment (the mic has to open). A second tap in that moment used to open a second mic whose stop
   * was lost, so it kept listening after the conversation ended; now a start in progress is the only one, and an
   * End pressed while it opens closes it as soon as it is open.
   */
  async function startConvo(): Promise<void> {
    if (!on || stopConvo.current || convoStarting.current || !st.whisper) return
    convoStarting.current = true
    cancelStart.current = false
    // A conversation starts with Jarvis's voice on, whatever was muted before.
    setMuted(false)
    try {
      const stopMic = await startConversation({
        onUtterance: (wav, info) => {
          // Transcribed in order, so fragments join in the order they were said.
          joiner.transcribing()
          transcripts.current = transcripts.current.then(() => heard(wav, true, info)).catch(() => joiner.nothing())
        },
        onVoice: (u) =>
          api.voiceLog({ kind: 'utterance', id: u.id, start: u.startedAt, end: u.endedAt, peak: u.peak, mean: u.mean, floor: u.floor, threshold: u.threshold, ended: u.ended, onsetMs: u.onsetMs, gate: u.gate, echo: u.echo, playPeak: u.playPeak, overJarvis: u.overJarvis }),
        onBarge: (b) => api.voiceLog({ kind: 'barge', bargeMs: b.bargeMs, level: b.level, play: b.play, echo: b.echo }),
        onMic: (m) => api.voiceLog({ kind: 'mic', ...m }),
        onBargeIn: () => {
          quiet()
          replies.pause()
        },
        onSpeaking: (talking) => {
          setUserTalking(talking)
          joiner.speaking(talking)
          if (talking) lastActivity.current = Date.now()
        },
        jarvisSpeaking: () => speakingRef.current,
        micMuted: () => micOffRef.current,
        onMicLost: () => endConvo('The microphone stopped, so the conversation ended.')
      })
      if (cancelStart.current) {
        stopMic()
        return
      }
      stopConvo.current = stopMic
      setConvo(true)
      setMicOff(false)
      lastActivity.current = Date.now()
      cue('listening')
      setLine(wakeWordOn() ? 'Listening. Start with “Jarvis” when you talk to me.' : 'Listening. Just talk; press End or Esc to stop.')
    } catch (e) {
      setLine(`${micProblem(e)} Open Settings to check it.`)
    } finally {
      convoStarting.current = false
    }
  }

  function endConvo(message = ''): void {
    if (convoStarting.current) cancelStart.current = true
    if (!stopConvo.current) return
    stopConvo.current()
    stopConvo.current = null
    joiner.reset()
    setConvo(false)
    setUserTalking(false)
    cue('off')
    if (message) setLine(message)
  }

  // The Claude login. Main sends a fresh snapshot on every change and once a minute, so the countdown stays current.
  const [login, setLogin] = useState<LoginSnapshot | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  useEffect(() => {
    const off = api.onLogin(setLogin)
    // A snapshot already pushed is newer than this answer.
    void api.login().then((s) => setLogin((now) => now ?? s))
    return off
  }, [])
  /** Opens the panel only: a sign-in starts from the panel's own button. */
  const openLogin = (): void => {
    setLoginOpen(true)
    void api.loginCheck().then(setLogin)
  }

  useEffect(() => {
    if (!panel || loginOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) closePanel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // The monitor measures faster while its panel is open.
  useEffect(() => {
    void api.resourcesFast(panel === 'limits')
  }, [panel])

  // A soft tick every 2 seconds while Jarvis works out its answer in a conversation, so silence never feels dead.
  useEffect(() => {
    if (!convo || mode !== 'thinking') return
    const t = setInterval(() => cue('tick'), 2000)
    return () => clearInterval(t)
  }, [convo, mode])

  // Hiding or minimising the window ends a conversation, so the mic is never left open out of sight.
  useEffect(() => {
    if (!convo) return
    const onHide = (): void => {
      if (document.hidden) endConvo('Conversation ended when the window was hidden.')
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  })

  // Esc ends a conversation; so does a long quiet stretch, so the mic never stays open by accident.
  useEffect(() => {
    if (!convo) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') endConvo('Conversation ended.')
    }
    window.addEventListener('keydown', onKey)
    const t = setInterval(() => {
      const busy = speakingRef.current || st.sessions.some((s) => JARVIS.has(s.id) && s.status === 'working')
      if (busy) lastActivity.current = Date.now()
      else if (Date.now() - lastActivity.current > QUIET_END_MS) endConvo('I stopped listening after a quiet minute and a half.')
    }, 1000)
    return () => {
      window.removeEventListener('keydown', onKey)
      clearInterval(t)
    }
  })

  async function talkStart(): Promise<void> {
    if (!on || stopRec.current || convo) return
    if (micOffRef.current) {
      setLine('Your mic is muted. Unmute it to talk.')
      return
    }
    quiet()
    replies.pause()
    setPtt(true)
    talkReleased.current = false
    talkOpening.current = true
    try {
      const stopFn = await record()
      talkOpening.current = false
      if (talkReleased.current) {
        // Let go before the mic was open: stop it and say how to talk.
        await stopFn()
        setPtt(false)
        setLine('Hold the mic while you speak, then let go.')
        return
      }
      stopRec.current = stopFn
      setListening(true)
    } catch (e) {
      talkOpening.current = false
      setPtt(false)
      setLine(`${micProblem(e)} Open Settings to check it.`)
    }
  }

  async function talkEnd(): Promise<void> {
    if (talkOpening.current) talkReleased.current = true
    const stopFn = stopRec.current
    if (!stopFn) return
    stopRec.current = null
    setListening(false)
    try {
      const rec = await stopFn()
      if (rec.seconds < 0.4) return setLine('Hold the mic while you speak, then let go.')
      if (rec.peak < 0.02) return setLine('No sound reached me from the microphone. Open Settings to pick the right one and test it.')
      await heard(rec.wav)
    } finally {
      setPtt(false) // empty, errored or sent (send turned it off right after answered)
    }
  }

  const openPanel = (p: Panel): void => {
    setClosing(false)
    setInboxAt(null)
    setPanel(p)
    if (p === 'waiting') setToast(null)
  }
  const closePanel = (): void => {
    setClosing(true)
    setTimeout(() => {
      setPanel(null)
      setClosing(false)
    }, PANEL_MS)
  }
  const waiting = on ? st.questions.length : 0
  const chatProjects = [...new Set(st.conversation.map((m) => m.project).filter((p): p is string => !!p))]
  const shown = chatTab === 'All' ? st.conversation : st.conversation.filter((m) => m.project === chatTab)
  const waitingElsewhere = on ? st.questions.filter((q) => q.project !== st.topic).length : 0
  const leads = st.sessions.filter((s) => s.id !== 'front').map((s) => (s.id === 'director' ? { ...s, name: 'Jarvis (directing)' } : s))
  const lead: Session | undefined = leads.find((s) => s.id === openId)
  const stateWord =
    mode === 'off' ? 'Tap the orb to start'
      : mode === 'starting' ? 'Starting'
        : mode === 'hearing' ? (convo ? 'You’re talking' : 'Listening')
          : mode === 'listening' ? 'Listening'
            : mode === 'idle' ? (convo ? 'Mic muted' : 'Tap me to talk')
              : mode
  const waitingLabel = waitingRepliesLabel(queued, replies.holding())

  return (
    <div className={`jv ${chatOpen ? 'with-chat' : ''}`}>
      <div className="main">
        <header className="top">
          <div className="brand">
            <span className="wordmark">JARVIS</span>
            <span className={`dot ${on ? 'st-done' : 'st-off'}`} aria-hidden="true" />
            {convo ? <span className="live"><span className="live-dot" aria-hidden="true" />Live</span> : <span className="mono small">{on ? 'On' : 'Off'}</span>}
            {on && st.voiceMode && (() => {
              const m = voiceModeLabel(st.voiceMode)
              return <span className="mono small mode-line" title={m.title}>{m.text}</span>
            })()}
            {on && st.remote && st.remote !== 'off' && (() => {
              const p = phoneLabel(st.remote)
              return (
                <button className={`phone phone-${st.remote}`} title={p.title} onClick={() => void api.reconnectPhone().then((m) => { setLine(m); void refresh() })}>
                  <span className="phone-dot" aria-hidden="true" />
                  {p.text}
                </button>
              )
            })()}
            {st.brief && st.brief.startedAt !== briefSeen && (() => {
              const b = briefLine(st.brief)
              return (
                <span className="topic" role="status" title={b.detail}>
                  <span className={`dot st-${b.tone}`} aria-hidden="true" />{b.text}
                  {st.brief.state !== 'running' && <button className="topic-more" aria-label="Dismiss" onClick={() => setBriefSeen(st.brief!.startedAt)}>Dismiss</button>}
                </span>
              )
            })()}
            {queued > 0 && (
              <span className="topic" title={waitingLabel.title}>
                {waitingLabel.text}
              </span>
            )}
            {login && <LoginChip view={login.view} onStart={openLogin} />}
            {micOff && <button className="mic-muted" onClick={() => setMicOff(false)} title={micMutedLabel.title}><Icon name="micOff" size={14} />{micMutedLabel.text}</button>}
            {on && st.topic && (
              <span className="focus" title={topicLabel.title}>
                <span className="focus-label mono">{topicLabel.label}</span>
                <strong>{st.topic}</strong>
                {(waiting > 0 || st.held > 0) && (
                  <button className="topic-more" onClick={() => openPanel('waiting')}>
                    {[waitingElsewhere > 0 ? `${waitingElsewhere} more waiting` : waiting > 0 ? `${waiting} waiting` : '', st.held > 0 ? `${st.held} update${st.held === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')}
                  </button>
                )}
              </span>
            )}
          </div>
          <nav className="icons" aria-label="Jarvis panels">
            <button className="ibtn" onClick={() => openPanel('sessions')} aria-label="Sessions"><Icon name="sessions" /></button>
            <button className="ibtn" onClick={() => openPanel('waiting')} aria-label={`Inbox, ${waiting}`}>
              <Icon name="bell" />
              {waiting > 0 && <span className="badge">{waiting}</span>}
            </button>
            <button className="ibtn" onClick={() => openPanel('limits')} aria-label="Plan limits"><Icon name="gauge" /></button>
            <button className="ibtn" onClick={() => openPanel('done')} aria-label="Done today"><Icon name="list" /></button>
            <button className="ibtn" onClick={() => openPanel('todo')} aria-label="To-do"><Icon name="todo" /></button>
            <button className="ibtn" onClick={() => openPanel('settings')} aria-label="Settings"><Icon name="settings" /></button>
          </nav>
        </header>

        {toast && on && !panel && (
          <button className="toast" onClick={() => openPanel('waiting')}>
            <span className="dot st-needs" aria-hidden="true" />{toast}
          </button>
        )}

        {st.autoOffer && (
          <section className="card offer" aria-label="New: Auto mode">
            <p className="set-note">
              <strong>New: Auto mode.</strong> A cheap front voice answers routine talk and hands planning to the Director ({st.autoOffer}). Switch to Auto? It takes effect after a restart.
            </p>
            <div className="lead-buttons">
              <button className="btn btn-primary" onClick={() => void api.answerAutoOffer(true).then((e) => { setLine(e.length ? e.join('; ') : 'Auto mode is saved. Restart Jarvis to use it.'); void refresh() })}>Switch to Auto</button>
              <button className="btn btn-quiet" onClick={() => void api.answerAutoOffer(false).then((e) => { if (e.length) setLine(e.join('; ')); void refresh() })}>Keep {st.autoOffer}</button>
            </div>
          </section>
        )}

        <main className="stage">
          <button
            className={`orb ${convo ? 'orb-convo' : ''}`}
            aria-label={!jarvis ? 'Start Jarvis' : convo ? 'Stop the conversation' : 'Start a conversation'}
            onClick={() => void (!jarvis ? start() : convo || convoStarting.current ? endConvo('Conversation ended.') : startConvo())}
          >
            <canvas ref={canvas} aria-hidden="true" />
          </button>
          <div className="state">{stateWord}</div>
          {starting >= 0 ? (
            <ol className="steps mono">
              {STEPS.map((s, i) => (
                <li key={s} style={{ color: i < starting || (i === STEPS.length - 1 && starting === i) ? '#86efac' : i === starting ? '#7dd3fc' : '#4b5876' }}>{s}</li>
              ))}
            </ol>
          ) : (
            <p className="line" aria-live="polite">{line}</p>
          )}
          {holdText && <p className="hint hold-line">{holdText}</p>}
          <PlanGuard plan={st.planGuard} onChange={() => void refresh()} />
          <Skills disabled={!on} onSend={(t) => void send(t)} />
        </main>

        <footer className="bottom">
          {convo ? (
            <div className="voicebar" role="group" aria-label="Conversation controls">
              <button className={`round ${micOff ? 'round-on' : ''}`} aria-pressed={micOff} aria-label={micOff ? 'Unmute the mic' : 'Mute the mic'} onClick={() => setMicOff(!micOff)}>
                <Icon name={micOff ? 'micOff' : 'mic'} size={24} />
              </button>
              <span className="voice-state mono">{micOff ? 'Mic muted' : stateWord}</span>
              <button className={`round round-small ${muted ? 'round-on' : ''}`} aria-pressed={muted} aria-label={muted ? "Turn Jarvis's voice on" : "Turn Jarvis's voice off"} onClick={() => { setMuted(!muted); hush() }}>
                <Icon name={muted ? 'muted' : 'sound'} size={20} />
              </button>
              <button className="round round-end" aria-label="End the conversation (Esc)" onClick={() => endConvo('Conversation ended.')}>
                <Icon name="close" size={24} />
              </button>
            </div>
          ) : (
          <div className="dock">
            <label style={{ flex: 1, minWidth: 0, display: 'flex' }}>
              <span className="sr">Message Jarvis</span>
              <input
                className="pill"
                value={draft}
                disabled={!on}
                placeholder={on ? 'Ask Jarvis anything' : 'Start Jarvis first'}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void send(draft)
                    setDraft('')
                  }
                }}
              />
            </label>
            <button className="ibtn" disabled={!on} aria-label="Send" onClick={() => { void send(draft); setDraft('') }}><Icon name="send" /></button>
            {/* Two separate mutes: Jarvis's voice (speaker) and your microphone. Each does only its own job. */}
            <button className={`ibtn ${muted ? 'ibtn-on' : ''}`} title={muted ? "Jarvis's voice is off" : "Jarvis's voice is on"} aria-label={muted ? "Turn Jarvis's voice on" : "Turn Jarvis's voice off"} aria-pressed={muted} onClick={() => { setMuted(!muted); hush() }}>
              <Icon name={muted ? 'muted' : 'sound'} />
            </button>
            <button className={`ibtn ${micOff ? 'ibtn-mute' : ''}`} title={micOff ? 'Your mic is muted' : 'Your mic is on'} aria-label={micOff ? 'Unmute your mic' : 'Mute your mic'} aria-pressed={micOff} onClick={() => setMicOff(!micOff)}>
              <Icon name={micOff ? 'micOff' : 'mic'} />
            </button>
            <button
              className={`mic ${listening ? 'mic-on' : ''}`}
              disabled={!on || !st.whisper || convo || micOff}
              aria-label={micOff ? 'Your mic is muted' : st.whisper ? 'Hold to talk' : 'Voice input is not set up'}
              aria-pressed={listening}
              onPointerDown={() => void talkStart()}
              onPointerUp={() => void talkEnd()}
              onPointerLeave={() => void talkEnd()}
              onKeyDown={(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); void talkStart() } }}
              onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); void talkEnd() } }}
            >
              <Icon name="mic" size={22} />
            </button>
          </div>
          )}
          <span className="hint">
            {!on ? 'Tap the orb to start Jarvis' : !st.whisper ? 'Voice input needs the local Whisper setup (voice/requirements.txt)' : convo ? 'Talk over Jarvis to interrupt. Say “stop listening”, press Esc or End to finish.' : 'Tap the orb for a conversation, or hold the mic'}
          </span>
        </footer>
      </div>

      <aside className="chat" aria-label="Conversation" aria-hidden={!chatOpen}>
        <div className="chat-head">
          <h2>Conversation</h2>
          <button className="ibtn" aria-label="Close the conversation" tabIndex={chatOpen ? 0 : -1} onClick={() => setChatOpen(false)}><Icon name="close" /></button>
        </div>
        <div className="chat-body">
          {chatProjects.length > 0 && (
            <div className="tabs" role="tablist" aria-label="Filter the conversation by topic">
              {['All', ...chatProjects].map((p) => (
                <button key={p} role="tab" aria-selected={chatTab === p} className={`tab ${chatTab === p ? 'tab-on' : ''}`} onClick={() => setChatTab(p)}>
                  {p !== 'All' && <span className="tag-dot" style={{ background: projectColour(p) }} aria-hidden="true" />}
                  {p}
                </button>
              ))}
            </div>
          )}
          {shown.length === 0 && <p style={{ margin: 0, fontSize: 15, color: '#9fb3cf' }}>{chatTab === 'All' ? 'No conversation yet today.' : `Nothing about ${chatTab} yet today.`}</p>}
          {shown.map((m) => {
            const { said, shows } = m.who === 'jarvis' ? splitShow(m.text) : { said: m.text, shows: [] }
            return (
              <div key={m.at + m.text} className="msg" style={{ alignItems: m.who === 'user' ? 'flex-end' : 'flex-start' }}>
                <span className="msg-meta">
                  <span className="mono" style={{ fontSize: 10, letterSpacing: '.14em', color: '#7d8fb0' }}>{m.who === 'user' ? 'YOU' : 'JARVIS'} · {time(m.at)}</span>
                  {m.project && (
                    <span className="tag" style={{ color: projectColour(m.project), borderColor: projectColour(m.project) }} title="Topic of this message; you are talking to Jarvis">about {m.project}</span>
                  )}
                  {m.who === 'jarvis' && m.from && <span className="mono from-label">{fromLabel(m.from)}</span>}
                </span>
                {said && (
                  <span className="bubble" style={{ background: m.who === 'user' ? 'rgba(125,211,252,.14)' : 'rgba(255,255,255,.05)', borderLeft: m.project ? `3px solid ${projectColour(m.project)}` : undefined }}>{rich(said)}</span>
                )}
                {m.who === 'jarvis' && said && (
                  <button className="replay" aria-label="Say this again" onClick={() => { quiet(); void say(m.text, { first: true }) }}>
                    <Icon name="sound" size={16} /> Replay
                  </button>
                )}
                {shows.map((u) => <Visual key={u} url={u} />)}
              </div>
            )
          })}
          <div ref={chatEnd} />
        </div>
      </aside>

      <button className={`ibtn chat-fab ${chatOpen ? 'ibtn-on' : ''}`} aria-label={chatOpen ? 'Close the conversation' : 'Open the conversation'} aria-pressed={chatOpen} onClick={() => setChatOpen(!chatOpen)}>
        <Icon name="chat" />
      </button>

      {panel && (
        <div className={`scrim ${closing ? 'closing' : ''}`} onClick={(e) => e.target === e.currentTarget && closePanel()}>
          <section className="sheet" role="dialog" aria-modal="true" aria-label={panel}>
            <div className="sheet-head">
              {panel === 'session' && <button className="ibtn" aria-label="Back to sessions" onClick={() => setPanel('sessions')}><Icon name="back" /></button>}
              <h2>{{ sessions: 'Sessions', session: lead?.name ?? 'Session', waiting: `Inbox${waiting ? ` (${waiting})` : ''}`, limits: 'Plan limits', done: 'Done today', todo: todoTitle(st.todos.items, st.todos.bad), settings: 'Settings' }[panel]}</h2>
              <button className="ibtn" aria-label="Close" autoFocus onClick={closePanel}><Icon name="close" /></button>
            </div>

            {panel === 'sessions' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {leads.length === 0 && <p className="small" style={{ fontSize: 15 }}>No project sessions running. Ask Jarvis to start one.</p>}
                {leads.map((s) => (
                  <button key={s.id} className="row" onClick={() => { setOpenId(s.id); setPanel('session') }}>
                    <span className={`dot st-${s.status}`} aria-hidden="true" />
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ fontSize: 15, fontWeight: 500 }}>{s.name}</span>
                      <span title={s.unsentWhy && `Goal not sent: ${s.unsentWhy}`} style={{ fontSize: 13, color: '#9fb3cf', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.unsentWhy ? `Goal not sent: ${s.unsentWhy}` : s.title ?? s.project}</span>
                      {s.id !== 'director' && <TimeLine value={s.time} />}
                    </span>
                    <span className="mono small" title={todoWhy(st.todos.items, st.todos.bad)}>{sessionTodo(st.todos.items, s.project, st.todos.bad)} · {s.model} · {statusText(s.status)}</span>
                    <Icon name="chevron" size={16} />
                  </button>
                ))}
              </div>
            )}

            {panel === 'session' && lead && <LeadPanel id={lead.id} statusText={statusText} tok={tok} onGone={() => setPanel('sessions')} onOpenInbox={(id) => { openPanel('waiting'); setInboxAt(id) }} />}

            {panel === 'waiting' && (on ? <Inbox items={st.questions} focusId={inboxAt} topic={st.topic} refresh={() => void refresh()} onConverse={() => { closePanel(); setChatOpen(true) }} onLogin={openLogin} /> : <p className="inbox-empty">Start Jarvis to see what is waiting.</p>)}

            {panel === 'limits' && <LimitsPanel st={st} res={res} />}

            {panel === 'done' && <DonePanel st={st} />}

            {panel === 'todo' && <TodoPanel st={st} />}

            {panel === 'settings' && <Settings whisper={st.whisper} running={!!jarvis} onStart={() => { closePanel(); void start() }} onStop={() => void stop()} onRestart={() => { closePanel(); void restart() }} />}
          </section>
        </div>
      )}

      {loginOpen && login && (
        <LoginPanel
          run={login.run}
          view={login.view}
          onStart={() => void api.loginStart()}
          onCancel={() => void api.loginCancel()}
          onSubmitCode={(code) => api.loginSubmitCode(code)}
          onCopy={() => api.loginCopyLink()}
          onClose={() => setLoginOpen(false)}
        />
      )}
    </div>
  )
}
