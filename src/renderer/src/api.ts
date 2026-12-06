import type { LastTask, LeadRecap, TaskState } from '../../shared/leadRecap.ts'
import type { LeadTimeInput } from '../../shared/leadTime.ts'
import type { ResourceSample, ResourceState } from '../../shared/types'
import type { Report } from '../../main/breakdown.ts'
import type { ReplyFrom } from '../../shared/voiceMode.ts'
import type { PlanView, ReserveView, ShutReading } from '../../shared/planTypes.ts'
import type { Entry } from '../../main/scorecard.ts'
import type { WeekReply } from '../../shared/weekView.ts'
import type { OpenTodos } from '../../main/todoTools.ts'
import type { LoginSnapshot } from '../../main/loginDesk.ts'
import type { Check } from '../../main/preflight.ts'
export type { ResourceSample, ReplyFrom, PlanView, ShutReading, Entry, WeekReply, LoginSnapshot, Check }
// The bridge the preload script exposes, typed for the window.

export interface Session { id: string; name: string; project: string; model: string; status: string; title?: string; unsentWhy?: string; time?: LeadTimeInput }
export interface Question {
  id: string
  kind: 'question' | 'report' | 'default' | 'login'
  from: string
  question: string
  options: string[]
  project: string | null
  urgency: 'now' | 'soon' | 'whenever'
  default: string | null
  deadline: number | null
  askedAt: number
  /** The whole reply a spoken question came from; null for other items. */
  context: string | null
  /** What the item is, in one plain sentence; `question` is what is asked. Absent on old and code-filed items. */
  summary?: string | null
  /** What the asker advises. */
  recommendation?: string | null
  /** Long detail, shown behind one click. */
  detail?: string | null
  /** A yes lets a guarded action run once. */
  approval?: boolean
  /** The fixed answers of an approval (a merge): one button each, empty box. */
  approvalChoices?: string[]
  /** Entries listed under the question (a batch approval or the away report); absent on old items. */
  items?: { n: number; text: string }[] | null
  /** True only for the away report: each entry gets an Overturn tick. */
  overturnable?: boolean
  /** Filed from a lead's held turn: never a note. */
  held?: 'question' | 'refusal'
}
export interface PlanLimit { usedPct: number; resetsAt: number | null }
export interface Limits { fiveHour: PlanLimit | null; sevenDay: PlanLimit | null; at: number }
export interface Voice { id: string; label: string; note: string; ready: boolean }
export interface Model { id: string; label: string; note: string }
export interface SubAgent { id: string; task: string; type: string; model: string; status: 'working' | 'done' | 'quiet'; tokens: number; startedAt: string | null }
export interface LeadDetail {
  /** The project's last finished-turn reports, newest first, in full. */
  reports?: { at: number; text: string }[]
  id: string
  name: string
  project: string
  model: string
  effort: string
  status: string
  title: string | null
  task: { goal: string; estimate: { minutes: number; tokens: number }; budget: { minutes: number; tokens: number }; startedAt: number } | null
  used: { minutes: number; tokens: number | null }
  byModel: Record<string, number>
  paused: boolean
  stuck: boolean
  subAgents: SubAgent[]
  activity: { at: string; text: string }[]
  lastReply: string | null
  progress: string
  recap: LeadRecap
  taskState: TaskState
  lastTask: LastTask | null
  questions: { id: string; question: string; options: string[] }[]
}
export interface Vault { path: string; access: 'read' | 'write' }
export interface ProfileForm { name: string; projectsRoot: string; mapDir: string; mapKind?: 'obsidian' | 'folder'; activeHours: [number, number]; vaults?: Vault[]; voice: string; directorModel: string; leadModel: string }
/** What the window opens on: the Jarvis screen, first-run setup, a missing Node.js, or a core that could not start. */
export type Boot = { stage: 'ready' } | { stage: 'setup'; badProfile: boolean } | { stage: 'blocked' } | { stage: 'failed'; message: string }

export interface BriefRun {
  state: 'running' | 'done' | 'failed'
  title: string
  startedAt: number
  endedAt?: number
  why?: string
}

export interface State {
  name: string
  sessions: Session[]
  questions: Question[]
  topic: string | null
  /** The topic when it is a mapped project; null for a free subject. */
  focus: string | null
  /** Lead updates held back while on a topic. */
  held: number
  /** The resource hold and its readings; null before setup. */
  resources?: ResourceState | null
  /** The plan-limit safeguard: hold, readings and the safe-to-shut-down reading; null before setup. */
  planGuard?: PlanView | null
  /** The latest morning brief or recap this session: running, done or failed (with the reason). */
  brief?: BriefRun | null
  /** The phone link (Remote Control): off, connecting, connected or lost. */
  remote?: string
  usage: string
  limits: Limits | null
  done: { at: string; text: string; project: string; outcome: string; goal: string; minutes: number | null; tokens: number | null }[]
  /** The open to-do items, or the n/a string, and the skipped lines. */
  todos: OpenTodos
  plan: { jarvisTokens: number; cachedTokens: number; committedTokens: number; perPct: number | null; runningLeads: number; queued: { project: string; startAt: number }[]; readingAt: number | null; breakdown: Report | null } | null
  conversation: { who: 'user' | 'jarvis'; text: string; at: string; project: string | null; from?: ReplyFrom }[]
  /** The live mode (front voice and Director models) from what is running now; null while Jarvis is off. */
  voiceMode?: string | null
  /** The current Director model when the one-time Auto offer is due; null otherwise. */
  autoOffer?: string | null
  whisper: boolean
  /** False when the app was opened by a test script. */
  autoStart?: boolean
}

export type Ev =
  | { kind: 'status'; id: string; name: string; status: string; title?: string; message?: string }
  | { kind: 'question'; id: string; from: string; question: string; options: string[] }
  | { kind: 'question-closed'; id: string }
  | { kind: 'log'; text: string }
  | { kind: 'brief' }
  | { kind: 'exit'; id: string; code: number }
  | { kind: 'reply'; text: string; silent?: boolean; origin?: 'desk' | 'event' | 'phone'; urgent?: boolean; from?: ReplyFrom }
  | { kind: 'done'; text: string; at: string }
  | { kind: 'topic'; topic: string | null }
  | { kind: 'held'; count: number }
  | { kind: 'remote'; state: string }
  | { kind: 'resources'; sample: ResourceSample }
  | { kind: 'resource-hold'; resources: ResourceState }
  | { kind: 'plan'; plan: PlanView }

export interface BriefSettings { enabled: boolean; time: string; timeZone: string; speak: boolean; days?: number[]; weekly?: boolean; recapDay?: number; wake?: boolean }
export interface WatchSettings { enabled: boolean; quietStart: string; quietEnd: string; dailyCap: number }
export interface WatchStatus { enabled: boolean; lastChecked: string | null; lastError: string | null; callsToday: number; cap: number; quiet: boolean; log: { at: string; postAt: string; outcome: string; note: string; text: string }[] }
export interface Connectors { keys: { garmin: boolean; t212: boolean; t212Env: 'live' | 'demo'; finnhub: boolean }; brief: BriefSettings; zone: string; watch: { settings: WatchSettings; status: WatchStatus } | null; reserve: ReserveView | null }

export interface DiscordState { tokenSet: boolean; userId: string; enabled: boolean; status: { state: 'off' | 'no-token' | 'no-user' | 'checking' | 'ready' | 'token-refused' | 'error'; reason: string; bot?: string; lastSent?: number }; pin: { set: boolean; locked: boolean; lockedUntil: number | null; off: boolean }; listening: { state: 'off' | 'connecting' | 'ready' | 'retrying' | 'token-refused' | 'error'; reason: string } }

export interface JarvisApi {
  boot(): Promise<Boot>
  /** Looks for Node.js again and starts Jarvis when it is there. */
  bootRetry(): Promise<Boot>
  preflight(): Promise<Check[]>
  /** The folders Jarvis's own sessions start in, and whether Claude Code trusts each. */
  trust(): Promise<{ folder: string; trusted: boolean }[]>
  setupDefaults(): Promise<ProfileForm>
  /** `errors` means nothing was saved; `warnings` come with a saved setup. */
  setup(profile: ProfileForm): Promise<{ errors: string[]; warnings: string[] }>
  vaults(): Promise<string[]>
  pickFolder(): Promise<string>
  map(): Promise<{ dir: string; kind: 'obsidian' | 'folder' } | null>
  openMap(): Promise<void>
  getVaults(): Promise<Vault[]>
  setVaults(list: Vault[]): Promise<string[]>
  getLeadLimits(): Promise<{ leadsPerProject: number; maxLeads: number }>
  setLeadLimits(perProject: number, max: number): Promise<string[]>
  /** null when started; otherwise why it could not start. */
  start(): Promise<string | null | undefined>
  stop(): Promise<void>
  tell(text: string, opts?: { to?: 'director' }): Promise<boolean>
  answer(id: string, text: string): Promise<boolean>
  converse(id: string): Promise<string>
  decide(id: string, decision: 'approve' | 'reject' | 'answer' | 'ok', comment?: string): Promise<string>
  state(): Promise<State>
  progress(id: string): Promise<string>
  leadDetail(id: string): Promise<LeadDetail | null>
  reconnectPhone(): Promise<string>
  resourcesFast(on: boolean): Promise<void>
  planPause(): Promise<string>
  planResume(): Promise<string>
  planShut(): Promise<ShutReading | null>
  reviewWording(): Promise<string>
  leadMessage(id: string, text: string): Promise<boolean>
  leadPause(id: string): Promise<boolean>
  leadStop(id: string): Promise<boolean>
  speak(text: string, voice?: string): Promise<ArrayBuffer>
  voices(): Promise<{ voices: Voice[]; chosen: string }>
  models(): Promise<{ models: Model[]; director: string; lead: string; running: string | null }>
  setModels(director: string, lead: string): Promise<string[]>
  answerAutoOffer(yes: boolean): Promise<string[]>
  setVoice(id: string): Promise<boolean>
  connectors(): Promise<Connectors>
  setKeys(change: Partial<Record<'garminKey' | 't212Key' | 't212Secret' | 't212Env' | 'finnhubKey', string>>): Promise<string[]>
  testConnector(which: 'garmin' | 't212' | 'finnhub'): Promise<string>
  setBrief(b: BriefSettings): Promise<string[]>
  setReserve(change: { fivePct?: number | null; weekPct?: number | null; fiveWindPct?: number | null; weekWindPct?: number | null }): Promise<string[]>
  setWatch(b: Partial<WatchSettings>): Promise<string[]>
  discord(): Promise<DiscordState>
  discordSetToken(token: string): Promise<string[]>
  discordRemoveToken(): Promise<void>
  discordSetPin(pin: string): Promise<string[]>
  discordRemovePin(): Promise<void>
  discordSet(change: { userId: string; enabled: boolean }): Promise<string[]>
  discordTest(): Promise<string>
  runBrief(): Promise<string>
  openBriefRules(): Promise<void>
  briefSetup(): Promise<string>
  transcribe(wav: ArrayBuffer): Promise<{ text?: string; error?: string }>
  voiceLog(entry: Record<string, unknown>): void
  /** Scorecards of the last 7 days; a string is an n/a line saying why there are none to show. */
  scorecardsList(): Promise<{ entries: Entry[] | string }>
  /** The latest weekly learning note, or null with a line saying why there is none yet. */
  scorecardsWeek(): Promise<WeekReply>
  /** Opens the full weekly note; '' when it was opened, else a plain reason to show. */
  scorecardsOpenWeek(): Promise<string>
  /** Gives a thumb (the latest one wins); resolves to a line for the user. */
  scorecardsRate(taskId: string, up: boolean, words: string): Promise<string>
  onScorecardsChanged(cb: () => void): () => void
  login(): Promise<LoginSnapshot>
  loginCheck(): Promise<LoginSnapshot>
  onLogin(cb: (s: LoginSnapshot) => void): () => void
  loginStart(): Promise<void>
  loginCancel(): Promise<void>
  /** False if the code was refused. */
  loginSubmitCode(code: string): Promise<boolean>
  /** Copies the current sign-in link; rejects if it could not. */
  loginCopyLink(): Promise<void>
  onEvent(cb: (e: Ev) => void): () => void
}

export const api = (window as unknown as { jarvis: JarvisApi }).jarvis
