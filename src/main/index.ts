// Electron main process: one window over the Jarvis core. With no profile yet, the window shows first-run setup.
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, powerSaveBlocker, safeStorage, session, shell, utilityProcess, type IpcMainInvokeEvent, type UtilityProcess } from 'electron'
import { isAbsolute, join } from 'node:path'
import { loginFailed, parseAuthStatus } from './claudeLogin.ts'
import { createLoginDesk } from './loginDesk.ts'
import { probeLogin } from './loginProbe.ts'
import { initialLogin, loginView } from './loginState.ts'
import { createCore, type Core, type CoreEvent } from './core.ts'
import { answerAutoOffer, autoOfferDue, backupBadProfile, check, defaultProfile, leadLimits, loadProfile, MODELS, obsidianVaults, profileFile, saveProfile, setLeadLimits, type Profile, type Vault } from './profile.ts'
import { allOk, checkNode, preflight } from './preflight.ts'
import { trusted } from './leadExit.ts'
import { keyStatus, loadKeys, saveKeys } from './connectors/keys.ts'
import { DEFAULT_BRIEF, rulesFile } from './brief.ts'
import { checkModels, type ModelCheck } from './modelCheck.ts'
import { newProfile } from './newProfile.ts'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { appendVoiceLog } from './voicelog.ts'
import { httpsTransport, Notifier, type DiscordItem } from './discord.ts'
import { hasToken, loadToken, removeToken, saveToken } from './discordToken.ts'
import { Gateway, shouldListen } from './discordGateway.ts'
import { Inbound, isAllowedDm } from './discordInbound.ts'
import { hasPin, PinGate, removePin, savePin } from './discordPin.ts'
import { createListener, createVoices, whisperPython } from './voice.ts'

app.setAppUserModelId('app.jarvis.director')
app.setPath('userData', process.env.JARVIS_USER_DATA ?? join(app.getPath('appData'), 'jarvis'))
// One Jarvis at a time: a second copy would start a second Director.
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

let win: BrowserWindow | null = null
let core: Core | null = null
const backlog: CoreEvent[] = []
const dataDir = (): string => app.getPath('userData')
const repoDir = (): string => app.getAppPath()
const listener = createListener(repoDir(), whisperPython(repoDir()))
const voices = createVoices(repoDir(), whisperPython(repoDir()))
/** The profile's voice id; an older bare Windows voice name ("Microsoft Hazel Desktop") counts as a Windows voice. */
const voiceId = (): string => {
  const v = core?.profile().voice ?? ''
  if (!v) return voices.fallback()
  return v.includes(':') ? v : `sapi:${v}`
}

// The Claude login at the desk: what core knows, and the one sign-in the window can run.
const authStatus = () => probeLogin(parseAuthStatus)
const loginDesk = createLoginDesk({
  view: () => core?.login() ?? loginView({ ...initialLogin, na: 'Jarvis is not set up yet.' }, Date.now()),
  check: async () => (core ? await core.loginCheck() : loginDesk.get().view),
  probe: authStatus,
  confirmed: () => core?.loginSignedIn(),
  clipboard,
  send: (s) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('jarvis:login-changed', s)
  }
})
/** The login channels answer the app window only. */
const fromWindow = <T>(e: IpcMainInvokeEvent, f: () => T): T => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) throw new Error('Only the Jarvis window can do that.')
  return f()
}

function send(e: CoreEvent): void {
  // Core has no event of its own for the login: its view is compared whenever anything else happens.
  loginDesk.changed()
  if (e.kind === 'scorecards-changed') {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('scorecards:changed')
    return
  }
  backlog.push(e)
  if (backlog.length > 500) backlog.shift()
  // Sessions keep reporting while Jarvis shuts down, after the window is gone (closing with X crashed here).
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('jarvis:event', e)
}

// Discord: Jarvis's own bot messages the user. The token is read from disk per call, never held, and never given to core.
const discordProfile = (): Profile | null => core?.profile() ?? loadProfile(dataDir())
let notifier: Notifier | null = null
let gateway: Gateway | null = null
let pin: PinGate | null = null
const discordCheck = (): void => {
  void notifier?.check().catch(() => {})
}
// Starts or stops receiving direct messages to match the settings; restart also reconnects (a replaced token).
const discordListen = (restart = false): void => {
  try {
    if (!gateway) return
    const want = shouldListen(discordProfile()?.discord, hasToken(dataDir()))
    if (gateway.running() && (!want || restart)) gateway.stop()
    if (want && !gateway.running()) gateway.start()
  } catch {
    /* receiving is a convenience */
  }
}
const notifyDiscord = (item: DiscordItem): void => {
  try {
    notifier?.add(item)
  } catch {
    /* Discord is a convenience */
  }
}

/** Keeps the PC from idle sleep while a run is open; asking twice changes nothing. */
let awakeId: number | null = null
const keepAwake = (on: boolean): void => {
  if (on) {
    if (awakeId === null || !powerSaveBlocker.isStarted(awakeId)) awakeId = powerSaveBlocker.start('prevent-app-suspension')
  } else if (awakeId !== null) {
    if (powerSaveBlocker.isStarted(awakeId)) powerSaveBlocker.stop(awakeId)
    awakeId = null
  }
}

/** Test scripts open the window with JARVIS_NO_AUTOSTART: they must not start claude to check a model. */
const modelProblems = async (models: string[]): Promise<ModelCheck> => (process.env.JARVIS_NO_AUTOSTART === '1' ? { refused: [], unchecked: [] } : checkModels(models))

/** Why the core could not be made, shown in the window. */
let startFailure = ''

async function startCore(profile: Profile): Promise<void> {
  // Test scripts open the window with JARVIS_NO_AUTOSTART: they must not read the real login.
  const login = process.env.JARVIS_NO_AUTOSTART === '1' ? undefined : { probe: authStatus, failedAt: loginFailed }
  try {
    core = await createCore({ login, keepAwake, repoDir: repoDir(), installed: app.isPackaged, dataDir: dataDir(), profile, quit: () => app.quit(), remote: process.env.JARVIS_REMOTE !== '0', notify: notifyDiscord, discordReply: (t) => { try { notifier?.reply(t) } catch { /* Discord is a convenience */ } }, discordSend: (t) => (notifier ? notifier.sendNow(t) : Promise.resolve({ ok: false as const, reason: 'Discord is not set up in Jarvis.' })), discordStatus: () => notifier?.status() ?? { state: 'off' as const, reason: 'Discord is not set up in Jarvis.' }, opener: { path: (p) => shell.openPath(p), url: (u) => shell.openExternal(u), shortcut: (p) => shell.readShortcutLink(p) } }, send)
  } catch (e) {
    console.error(e)
    startFailure = (e as Error)?.message || String(e)
  }
  // Up as soon as the core runs: with auto-start off the Director may not start for a while, and the restart script
  // rolls back a build that does not say it is up within 90 seconds.
  core?.markRestartUp()
}

/** An existing profile starts only with a working Node.js: without `node` the safety hooks of every session cannot run. */
let starting: Promise<void> | null = null
const startIfNode = (): Promise<void> =>
  (starting ??= (async () => {
    const profile = loadProfile(dataDir())
    if (!core && !startFailure && profile && (await checkNode()).state === 'ok') await startCore(profile)
  })().finally(() => {
    starting = null
  }))

const boot = () => {
  if (core) return { stage: 'ready' as const }
  if (startFailure) return { stage: 'failed' as const, message: startFailure }
  if (loadProfile(dataDir())) return { stage: 'blocked' as const }
  return { stage: 'setup' as const, badProfile: existsSync(profileFile(dataDir())) }
}

app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

// Resource monitor in its own process (src/main/sampler.ts, from an earlier app): a native crash there cannot take
// Jarvis down. Every 5 seconds, or every 2 while the plan limits panel is open.
let sampler: UtilityProcess | null = null
let samplerFast = false
function samplerConfig(): void {
  sampler?.postMessage({
    type: 'config',
    config: {
      mainPid: process.pid,
      appPids: app.getAppMetrics().map((m) => m.pid),
      panes: core?.host.jobs() ?? [],
      groups: [
        { id: 'speech', pids: [listener.pid()].filter((x): x is number => x !== null) },
        { id: 'voice', pids: [voices.pid()].filter((x): x is number => x !== null) }
      ],
      intervalMs: samplerFast ? 2000 : 5000
    }
  })
}
function startSampler(): void {
  sampler = utilityProcess.fork(join(__dirname, 'sampler.js'), [], { serviceName: 'Jarvis resource monitor' })
  sampler.on('message', (m: { type: string; data?: unknown }) => {
    if (m.type === 'sample') send({ kind: 'resources', sample: m.data } as unknown as CoreEvent)
  })
  sampler.on('exit', () => {
    sampler = null
    setTimeout(() => {
      if (!sampler && win) startSampler()
    }, 3000)
  })
  samplerConfig()
}

app.whenReady().then(async () => {
  // The microphone, for push-to-talk; nothing else is granted.
  // A dark title bar to match the window.
  nativeTheme.themeSource = 'dark'
  session.defaultSession.setPermissionRequestHandler((_wc, permission, done) => done(permission === 'media'))
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media')

  notifier = new Notifier({
    transport: () => (hasToken(dataDir()) ? httpsTransport(() => loadToken(dataDir(), safeStorage)) : null),
    userId: () => discordProfile()?.discord?.userId ?? null,
    enabled: () => discordProfile()?.discord?.enabled === true,
    hasToken: () => hasToken(dataDir())
  })
  pin = new PinGate({ dataDir: dataDir(), crypt: safeStorage })
  const inbound = new Inbound({
    allowedUserId: () => discordProfile()?.discord?.userId ?? null,
    list: () =>
      (core?.questions() ?? []).map((q) => ({ id: q.id, kind: q.kind, from: q.from, project: q.project ?? 'Jarvis', urgency: q.urgency, question: q.question, options: q.options, default: q.default, approval: q.approval })),
    decide: (id, decision, words, pinVerified) => core?.decideFromDiscord(id, decision, words, pinVerified) ?? 'Jarvis is not running.',
    tell: async (text) => (core ? await core.tellFromDiscord(text) : false),
    loggedOut: () => core?.login().loggedIn === false,
    pausePlan: () => core?.pausePlan('user') ?? 'Jarvis is not running.',
    resumePlan: () => core?.resumePlan() ?? 'Jarvis is not running.',
    stopRun: () => core?.stopRun() ?? 'Jarvis is not running.',
    rateTask: (want, up, words) => core?.rateTask(want, up, words, 'discord') ?? 'Jarvis is not running.',
    knowsTask: (want) => core?.knowsTask(want) ?? false,
    addTodo: (words) => core?.addTodoFromWords(words) ?? 'Jarvis is not running.',
    shutNow: async () => (core ? await core.shutNow() : { safe: false, rows: [], summary: 'n/a: Jarvis is not running.', at: Date.now() }),
    pin: { verify: (p) => pin!.verify(p), isSet: () => hasPin(dataDir()) },
    reply: (t) => { try { notifier?.reply(t) } catch { /* Discord is a convenience */ } }
  })
  gateway = new Gateway({
    token: () => loadToken(dataDir(), safeStorage),
    onMessage: (m) => {
      if (isAllowedDm(m, discordProfile()?.discord?.userId ?? null)) void inbound.handle(m)
    }
  })
  await startIfNode()
  discordCheck()
  discordListen()

  startSampler()
  // Sessions and helpers come and go: the monitor's list of what to measure follows them.
  setInterval(samplerConfig, 5000)
  ipcMain.handle('jarvis:resources-fast', (_e, on: boolean) => {
    samplerFast = !!on
    samplerConfig()
  })
  ipcMain.handle('jarvis:boot', () => boot())
  ipcMain.handle('jarvis:boot-retry', async () => {
    await startIfNode()
    discordCheck()
    discordListen()
    return boot()
  })
  ipcMain.handle('jarvis:preflight', () => preflight())
  // The folders Jarvis's own sessions start in (core.ts startDirector and frontDir). Read only: the user accepts trust.
  ipcMain.handle('jarvis:trust', () => {
    // An installed copy's Director runs in its own folder (core.ts directorDir), not the program folder.
    const director = join(dataDir(), 'director')
    if (app.isPackaged) mkdirSync(director, { recursive: true })
    const folders = [app.isPackaged ? director : repoDir()]
    if (core?.profile().directorModel === 'auto') {
      const front = join(dataDir(), 'front')
      mkdirSync(front, { recursive: true })
      folders.push(front)
    }
    return folders.map((folder) => ({ folder, trusted: trusted(folder) }))
  })
  ipcMain.handle('jarvis:setup-defaults', () => defaultProfile(dataDir()))
  ipcMain.handle('jarvis:vaults', () => obsidianVaults())
  ipcMain.handle('jarvis:pick-folder', async () => {
    const r = win ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] }) : null
    return r && !r.canceled ? (r.filePaths[0] ?? '') : ''
  })
  ipcMain.handle('jarvis:map', () => {
    const p = loadProfile(dataDir())
    return p ? { dir: p.mapDir, kind: p.mapKind ?? 'folder' } : null
  })
  ipcMain.handle('jarvis:get-vaults', () => core?.profile().vaults ?? [])
  ipcMain.handle('jarvis:set-vaults', (_e, list: Vault[]) => {
    const p = core?.profile()
    if (!p) return ['Jarvis is not set up yet']
    const vaults = (Array.isArray(list) ? list : []).map((v) => ({ path: String(v?.path ?? '').trim(), access: v?.access === 'write' ? ('write' as const) : ('read' as const) }))
    const next = { ...p, vaults }
    const errors = saveProfile(dataDir(), next)
    if (errors.length) return errors
    p.vaults = vaults
    core?.refreshRules()
    return []
  })
  ipcMain.handle('jarvis:get-lead-limits', () => leadLimits(core?.profile() ?? {}))
  ipcMain.handle('jarvis:set-lead-limits', (_e, perProject: unknown, max: unknown) => {
    const p = core?.profile()
    return p ? setLeadLimits(dataDir(), p, perProject, max) : ['Jarvis is not set up yet']
  })
  ipcMain.handle('jarvis:open-map', () => {
    const p = loadProfile(dataDir())
    if (!p) return
    const home = join(p.mapDir, 'Project map.md')
    // In a vault Obsidian opens the map's home note; otherwise the folder opens in Explorer.
    if (p.mapKind === 'obsidian') void shell.openExternal(`obsidian://open?path=${encodeURIComponent(home)}`)
    else void shell.openPath(p.mapDir)
  })
  let settingUp = false
  ipcMain.handle('jarvis:setup', async (_e, p: Profile) => {
    const result = (errors: string[], warnings: string[] = []) => ({ errors, warnings })
    // A usable profile is never overwritten, also while it waits for Node.js.
    if (core || startFailure || loadProfile(dataDir())) return result([])
    if (settingUp) return result(['a moment: setup is already being saved'])
    settingUp = true
    try {
      if (!allOk(await preflight())) return result(['every "This PC" check to pass (press Check again)'])
      const next = newProfile(dataDir(), p)
      const errors = check(next)
      if (next.projectsRoot.trim() && !isAbsolute(next.projectsRoot)) errors.push('a full path for the projects folder')
      if (next.mapDir.trim() && !isAbsolute(next.mapDir)) errors.push('a full path for the map folder')
      if (errors.length) return result(errors)
      const models = await modelProblems([next.directorModel, next.leadModel])
      if (models.refused.length) return result(models.refused)
      mkdirSync(next.projectsRoot, { recursive: true })
      backupBadProfile(dataDir())
      const unsaved = saveProfile(dataDir(), next)
      if (unsaved.length) return result(unsaved)
      await startCore(loadProfile(dataDir())!)
      discordCheck()
      discordListen()
      return result([], models.unchecked)
    } catch (e) {
      return result([`a setup that can be saved (${(e as Error).message})`])
    } finally {
      settingUp = false
    }
  })
  ipcMain.handle('jarvis:start', () => {
    const why = core?.startDirector() ?? 'Jarvis is not set up yet.'
    if (why) return why
    listener.warm()
    if (voiceId().startsWith('kokoro:')) voices.warm()
  })
  ipcMain.handle('jarvis:stop', async () => {
    if (!core) return
    core.cancelPendingGoals()
    for (const s of core.sessions()) await core.host.stop(s.id)
  })
  ipcMain.handle('jarvis:tell', (_e, text: string, opts?: { to?: string }) => core?.tell(String(text), opts?.to === 'director' ? { to: 'director' } : undefined) ?? false)
  ipcMain.handle('jarvis:answer', (_e, id: string, text: string) => core?.answerByUser(String(id), String(text)) ?? false)
  ipcMain.handle('jarvis:converse', (_e, id: string) => core?.converse(String(id)) ?? '')
  ipcMain.handle('jarvis:decide', (_e, id: string, decision: string, comment: string) =>
    ['approve', 'reject', 'answer', 'ok'].includes(String(decision)) ? (core?.decideByUser(String(id), decision as 'approve', String(comment ?? '')) ?? '') : '')
  ipcMain.handle('jarvis:state', () => ({
    name: core?.profile().name ?? '',
    sessions: core?.sessions() ?? [],
    questions: core?.questions() ?? [],
    topic: core?.topic() ?? null,
    focus: core?.focus() ?? null,
    held: core?.heldCount() ?? 0,
    resources: core?.resources() ?? null,
    // 'plan' is already the usage detail below, so the plan-limit safeguard is planGuard.
    planGuard: core?.plan() ?? null,
    brief: core?.briefRun() ?? null,
    remote: core?.remote() ?? 'off',
    usage: core?.usage() ?? '',
    plan: core?.planDetail() ?? null,
    limits: core?.limits() ?? null,
    done: core?.doneToday() ?? [],
    todos: core?.todos() ?? { items: 'n/a: Jarvis is not running.', bad: 0 },
    conversation: core?.conversation() ?? [],
    voiceMode: core?.voiceMode() ?? null,
    whisper: whisperPython(repoDir()) !== null,
    autoOffer: core ? (autoOfferDue(core.profile()) ? core.profile().directorModel : null) : null,
    // Test scripts open the window without starting Claude sessions.
    autoStart: process.env.JARVIS_NO_AUTOSTART !== '1'
  }))
  ipcMain.handle('jarvis:plan-pause', () => core?.pausePlan('user') ?? 'Jarvis is not running.')
  ipcMain.handle('scorecards:list', () => core?.scorecardList() ?? { entries: 'n/a: Jarvis is not running.' })
  ipcMain.handle('scorecards:rate', (_e, taskId: unknown, up: unknown, words: unknown) =>
    core?.rateTask(String(taskId ?? ''), up === true, typeof words === 'string' ? words : '', 'screen') ?? 'Jarvis is not running.')
  ipcMain.handle('scorecards:week', () => core?.scorecardWeek() ?? { view: null, note: 'n/a: Jarvis is not running.' })
  ipcMain.handle('scorecards:openWeek', () => core?.openWeekNote() ?? 'Jarvis is not running.')
  ipcMain.handle('jarvis:plan-resume',() => core?.resumePlan() ?? 'Jarvis is not running.')
  ipcMain.handle('jarvis:plan-shut', () => core?.shutNow() ?? null)
  ipcMain.handle('jarvis:reconnect-phone', () => core?.reconnectPhone() ?? 'Jarvis is not running.')
  ipcMain.handle('jarvis:review-wording', () => core?.reviewWording() ?? 'Jarvis is not running.')
  ipcMain.handle('jarvis:lead-detail', (_e, id: string) => core?.leadDetail(String(id)) ?? null)
  ipcMain.handle('jarvis:lead-message', (_e, id: string, text: string) => (String(text).trim() ? (core?.messageLeadAsUser(String(id), String(text).trim()) ?? false) : false))
  ipcMain.handle('jarvis:lead-pause', (_e, id: string) => core?.pauseLead(String(id)) ?? false)
  ipcMain.handle('jarvis:lead-stop', (_e, id: string) => core?.stopLeadAsUser(String(id)) ?? false)
  ipcMain.handle('jarvis:progress', (_e, id: string) => {
    const project = core?.projectOf(String(id))
    return project ? core!.progress(project) : 'n/a (NO-PROJECT)'
  })
  ipcMain.handle('jarvis:speak', async (_e, text: string, id?: string) => {
    const wav = await voices.speak(String(text), typeof id === 'string' && id ? id : voiceId())
    return wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength)
  })
  ipcMain.handle('jarvis:models', () => ({
    models: MODELS,
    director: core?.profile().directorModel ?? 'fable',
    lead: core?.profile().leadModel ?? 'sonnet',
    running: core?.sessions().find((s) => s.id === 'director')?.model ?? null
  }))
  ipcMain.handle('jarvis:set-models', (_e, director: string, lead: string) => {
    const p = core?.profile()
    if (!p) return ['Jarvis is not set up yet']
    // Choosing the Director model here counts as answering the Auto offer.
    const next = { ...p, directorModel: String(director), leadModel: String(lead), ...(String(director) !== p.directorModel ? { autoOffered: true } : {}) }
    const errors = saveProfile(dataDir(), next)
    if (!errors.length) Object.assign(p, next)
    return errors
  })
  ipcMain.handle('jarvis:answer-auto-offer', (_e, yes: boolean) => {
    const p = core?.profile()
    if (!p) return ['Jarvis is not set up yet']
    const next = answerAutoOffer(p, yes === true)
    const errors = saveProfile(dataDir(), next)
    if (!errors.length) Object.assign(p, next)
    return errors
  })
  ipcMain.handle('jarvis:voices', () => ({ voices: voices.list(), chosen: voiceId() }))
  ipcMain.handle('jarvis:set-voice', (_e, id: string) => {
    const p = core?.profile()
    if (!p || !voices.list().some((v) => v.id === id && v.ready)) return false
    p.voice = String(id)
    return saveProfile(dataDir(), p).length === 0
  })

  // Connectors: the window only ever learns whether a key is set, never the key.
  ipcMain.handle('jarvis:connectors', () => ({
    keys: keyStatus(loadKeys(dataDir())),
    brief: { ...DEFAULT_BRIEF, ...(core?.profile().brief ?? {}) },
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    watch: core ? { settings: core.watchSettings(), status: core.watchStatus() } : null,
    reserve: core?.reserveSettings() ?? null
  }))
  ipcMain.handle('jarvis:set-watch', (_e, b: Record<string, unknown>) => {
    if (!core) return ['Jarvis is not set up yet']
    const o = (b ?? {}) as Record<string, unknown>
    return core.setWatch({
      enabled: typeof o.enabled === 'boolean' ? o.enabled : undefined,
      quietStart: typeof o.quietStart === 'string' ? o.quietStart : undefined,
      quietEnd: typeof o.quietEnd === 'string' ? o.quietEnd : undefined,
      dailyCap: typeof o.dailyCap === 'number' ? o.dailyCap : undefined
    })
  })
  ipcMain.handle('jarvis:set-keys', (_e, change: Record<string, string>) => {
    const allowed = ['garminKey', 't212Key', 't212Secret', 't212Env', 'finnhubKey']
    const clean = Object.fromEntries(Object.entries(change ?? {}).filter(([k, v]) => allowed.includes(k) && typeof v === 'string'))
    return saveKeys(dataDir(), clean)
  })
  ipcMain.handle('jarvis:test-connector', (_e, which: string) => (core ? core.testConnector(which === 'garmin' || which === 'finnhub' ? which : 't212') : 'Jarvis is not set up yet.'))
  ipcMain.handle('jarvis:set-brief', (_e, b: Record<string, unknown>) => {
    if (!core) return ['Jarvis is not set up yet']
    const o = (b ?? {}) as Record<string, unknown>
    return core.setBrief({
      enabled: typeof o.enabled === 'boolean' ? o.enabled : undefined,
      time: typeof o.time === 'string' ? o.time : undefined,
      timeZone: typeof o.timeZone === 'string' ? o.timeZone : undefined,
      speak: typeof o.speak === 'boolean' ? o.speak : undefined,
      days: Array.isArray(o.days) ? (o.days as number[]) : undefined,
      weekly: typeof o.weekly === 'boolean' ? o.weekly : undefined,
      recapDay: typeof o.recapDay === 'number' ? o.recapDay : undefined,
      wake: typeof o.wake === 'boolean' ? o.wake : undefined
    })
  })
  ipcMain.handle('jarvis:set-reserve', (_e, b: Record<string, unknown>) => {
    if (!core) return ['Jarvis is not set up yet']
    const o = (b ?? {}) as Record<string, unknown>
    // Passed on as given: core validates, so a bad value is refused rather than dropped.
    return core.setReserve({ fivePct: o.fivePct, weekPct: o.weekPct, fiveWindPct: o.fiveWindPct, weekWindPct: o.weekWindPct })
  })
  ipcMain.handle('jarvis:brief-setup', () =>(core ? core.briefSetup() : 'Jarvis is not set up yet.'))
  ipcMain.handle('jarvis:open-brief-rules', () => {
    const f = rulesFile(dataDir())
    if (!existsSync(f)) writeFileSync(f, readFileSync(join(repoDir(), 'director', 'brief-rules.md'), 'utf8').replace(/\{\{\s*name\s*\}\}/g, core?.profile().name ?? 'you'))
    void shell.openPath(f)
  })
  ipcMain.handle('jarvis:run-brief', () => (core ? core.morningBrief(true) : 'Jarvis is not set up yet.'))

  // Discord: the window only ever learns whether a token is set, never the token.
  ipcMain.handle('jarvis:discord', () => {
    const d = discordProfile()?.discord
    return {
      tokenSet: hasToken(dataDir()),
      userId: d?.userId ?? '',
      enabled: d?.enabled === true,
      status: notifier?.status() ?? { state: 'off', reason: 'Jarvis is not ready yet.' },
      pin: pin?.state() ?? { set: false, locked: false, lockedUntil: null, off: false },
      listening: gateway?.status() ?? { state: 'off', reason: 'Jarvis is not ready yet.' }
    }
  })
  ipcMain.handle('jarvis:discord-set-token', async (_e, token: unknown) => {
    if (typeof token !== 'string') return ['a token']
    const errors = saveToken(dataDir(), token, safeStorage)
    if (!errors.length) {
      await notifier?.check().catch(() => {})
      discordListen(true)
    }
    return errors
  })
  ipcMain.handle('jarvis:discord-set-pin', (_e, value: unknown) => (typeof value === 'string' ? savePin(dataDir(), value, safeStorage) : ['a PIN of 6 to 12 digits']))
  ipcMain.handle('jarvis:discord-remove-pin', () => {
    removePin(dataDir())
  })
  ipcMain.handle('jarvis:discord-remove-token', async () => {
    removeToken(dataDir())
    await notifier?.check().catch(() => {})
    discordListen()
  })
  ipcMain.handle('jarvis:discord-set', async (_e, change: { userId?: unknown; enabled?: unknown }) => {
    const p = discordProfile()
    if (!p) return ['Jarvis is not set up yet']
    const userId = typeof change?.userId === 'string' ? change.userId.trim() : (p.discord?.userId ?? '')
    const discord = { ...p.discord, enabled: typeof change?.enabled === 'boolean' ? change.enabled : p.discord?.enabled === true, ...(userId ? { userId } : {}) }
    if (!userId) delete discord.userId
    const next = { ...p, discord }
    const errors = saveProfile(dataDir(), next)
    if (errors.length) return errors
    p.discord = discord
    await notifier?.check().catch(() => {})
    discordListen()
    return []
  })
  ipcMain.handle('jarvis:discord-test', async () => (notifier ? await notifier.test().catch(() => 'The test message could not be sent.') : 'Jarvis is not ready yet.'))

  ipcMain.handle('jarvis:login', (e) => fromWindow(e, () => loginDesk.get()))
  ipcMain.handle('jarvis:login-start', (e) => fromWindow(e, () => loginDesk.start()))
  ipcMain.handle('jarvis:login-cancel', (e) => fromWindow(e, () => loginDesk.cancel()))
  ipcMain.handle('jarvis:login-code', (e, code: unknown) => fromWindow(e, () => loginDesk.submitCode(code)))
  ipcMain.handle('jarvis:login-copy', (e) => fromWindow(e, () => loginDesk.copyLink()))
  ipcMain.handle('jarvis:login-check', (e) => fromWindow(e, () => loginDesk.check()))
  // The view's time left goes stale.
  setInterval(() => loginDesk.push(), 60_000)

  ipcMain.on('jarvis:voice-log',(_e, entry: unknown) => {
    try {
      appendVoiceLog(join(dataDir(), 'voice-log.jsonl'), entry)
    } catch {
      /* the log is a convenience */
    }
  })
  ipcMain.handle('jarvis:transcribe', async (_e, wav: ArrayBuffer) => {
    try {
      return { text: await listener.transcribe(Buffer.from(wav)) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  })

  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 360,
    minHeight: 640,
    backgroundColor: '#05060c',
    title: 'Jarvis',
    icon: join(repoDir(), 'build', 'icon.png'),
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  })
  win.removeMenu()
  // Links Jarvis shows open in the user's browser; nothing else opens a window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.on('closed', () => {
    win = null
  })
  // F11 toggles full screen and Esc leaves it, handled here so the page needs no global key handler.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !win) return
    if (input.key === 'F11') {
      e.preventDefault()
      win.setFullScreen(!win.isFullScreen())
    } else if (input.key === 'Escape' && win.isFullScreen()) {
      win.setFullScreen(false)
    }
  })
  // The title bar's own maximise button (and double-clicking the title bar) takes Jarvis full screen.
  win.on('maximize', () => {
    if (!win) return
    win.unmaximize()
    win.setFullScreen(true)
  })

  if (process.env.ELECTRON_RENDERER_URL) await win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await win.loadFile(join(__dirname, '../renderer/index.html'))
})

let quitting = false
app.on('before-quit', (e) => {
  if (quitting) return
  e.preventDefault()
  quitting = true
  loginDesk.cancel()
  listener.stop()
  voices.stop()
  notifier?.stop()
  gateway?.stop()
  void (core ? core.shutdown() : Promise.resolve()).finally(() => app.quit())
})
app.on('window-all-closed', () => app.quit())
