import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('jarvis', {
  boot: (): Promise<unknown> => ipcRenderer.invoke('jarvis:boot'),
  bootRetry: (): Promise<unknown> => ipcRenderer.invoke('jarvis:boot-retry'),
  preflight: (): Promise<unknown> => ipcRenderer.invoke('jarvis:preflight'),
  trust: (): Promise<unknown> => ipcRenderer.invoke('jarvis:trust'),
  setupDefaults: (): Promise<unknown> => ipcRenderer.invoke('jarvis:setup-defaults'),
  setup: (profile: unknown): Promise<{ errors: string[]; warnings: string[] }> => ipcRenderer.invoke('jarvis:setup', profile),
  vaults: (): Promise<string[]> => ipcRenderer.invoke('jarvis:vaults'),
  pickFolder: (): Promise<string> => ipcRenderer.invoke('jarvis:pick-folder'),
  map: (): Promise<unknown> => ipcRenderer.invoke('jarvis:map'),
  openMap: (): Promise<void> => ipcRenderer.invoke('jarvis:open-map'),
  getVaults: (): Promise<unknown> => ipcRenderer.invoke('jarvis:get-vaults'),
  setVaults: (list: unknown): Promise<string[]> => ipcRenderer.invoke('jarvis:set-vaults', list),
  getLeadLimits: (): Promise<unknown> => ipcRenderer.invoke('jarvis:get-lead-limits'),
  setLeadLimits: (perProject: number, max: number): Promise<string[]> => ipcRenderer.invoke('jarvis:set-lead-limits', perProject, max),
  start: (): Promise<string | null> => ipcRenderer.invoke('jarvis:start'),
  stop: (): Promise<void> => ipcRenderer.invoke('jarvis:stop'),
  tell: (text: string, opts?: { to?: 'director' }): Promise<boolean> => ipcRenderer.invoke('jarvis:tell', text, opts),
  answer: (id: string, text: string): Promise<boolean> => ipcRenderer.invoke('jarvis:answer', id, text),
  converse: (id: string): Promise<string> => ipcRenderer.invoke('jarvis:converse', id),
  decide: (id: string, decision: string, comment?: string): Promise<string> => ipcRenderer.invoke('jarvis:decide', id, decision, comment ?? ''),
  state: (): Promise<unknown> => ipcRenderer.invoke('jarvis:state'),
  progress: (id: string): Promise<string> => ipcRenderer.invoke('jarvis:progress', id),
  leadDetail: (id: string): Promise<unknown> => ipcRenderer.invoke('jarvis:lead-detail', id),
  reconnectPhone: (): Promise<string> => ipcRenderer.invoke('jarvis:reconnect-phone'),
  resourcesFast: (on: boolean): Promise<void> => ipcRenderer.invoke('jarvis:resources-fast', on),
  planPause: (): Promise<string> => ipcRenderer.invoke('jarvis:plan-pause'),
  scorecardsList: (): Promise<unknown> => ipcRenderer.invoke('scorecards:list'),
  scorecardsWeek: (): Promise<unknown> => ipcRenderer.invoke('scorecards:week'),
  scorecardsOpenWeek: (): Promise<unknown> => ipcRenderer.invoke('scorecards:openWeek'),
  scorecardsRate: (taskId: string, up: boolean, words: string): Promise<string> => ipcRenderer.invoke('scorecards:rate', taskId, up, words),
  onScorecardsChanged: (cb: () => void): (() => void) => {
    const h = (): void => cb()
    ipcRenderer.on('scorecards:changed', h)
    return () => ipcRenderer.removeListener('scorecards:changed', h)
  },
  planResume:(): Promise<string> => ipcRenderer.invoke('jarvis:plan-resume'),
  planShut: (): Promise<unknown> => ipcRenderer.invoke('jarvis:plan-shut'),
  reviewWording: (): Promise<string> => ipcRenderer.invoke('jarvis:review-wording'),
  leadMessage: (id: string, text: string): Promise<boolean> => ipcRenderer.invoke('jarvis:lead-message', id, text),
  leadPause: (id: string): Promise<boolean> => ipcRenderer.invoke('jarvis:lead-pause', id),
  leadStop: (id: string): Promise<boolean> => ipcRenderer.invoke('jarvis:lead-stop', id),
  speak: (text: string, voice?: string): Promise<ArrayBuffer> => ipcRenderer.invoke('jarvis:speak', text, voice),
  voices: (): Promise<unknown> => ipcRenderer.invoke('jarvis:voices'),
  models: (): Promise<unknown> => ipcRenderer.invoke('jarvis:models'),
  setModels: (director: string, lead: string): Promise<string[]> => ipcRenderer.invoke('jarvis:set-models', director, lead),
  answerAutoOffer: (yes: boolean): Promise<string[]> => ipcRenderer.invoke('jarvis:answer-auto-offer', yes),
  setVoice: (id: string): Promise<boolean> => ipcRenderer.invoke('jarvis:set-voice', id),
  connectors: (): Promise<unknown> => ipcRenderer.invoke('jarvis:connectors'),
  setKeys: (change: Record<string, string>): Promise<string[]> => ipcRenderer.invoke('jarvis:set-keys', change),
  testConnector: (which: string): Promise<string> => ipcRenderer.invoke('jarvis:test-connector', which),
  setBrief: (b: unknown): Promise<string[]> => ipcRenderer.invoke('jarvis:set-brief', b),
  setReserve: (c: unknown): Promise<string[]> => ipcRenderer.invoke('jarvis:set-reserve', c),
  setWatch: (b: unknown): Promise<string[]> => ipcRenderer.invoke('jarvis:set-watch', b),
  discord: (): Promise<unknown> => ipcRenderer.invoke('jarvis:discord'),
  discordSetToken: (token: string): Promise<string[]> => ipcRenderer.invoke('jarvis:discord-set-token', token),
  discordRemoveToken: (): Promise<void> => ipcRenderer.invoke('jarvis:discord-remove-token'),
  discordSetPin: (pin: string): Promise<string[]> => ipcRenderer.invoke('jarvis:discord-set-pin', pin),
  discordRemovePin: (): Promise<void> => ipcRenderer.invoke('jarvis:discord-remove-pin'),
  discordSet: (change: { userId: string; enabled: boolean }): Promise<string[]> => ipcRenderer.invoke('jarvis:discord-set', change),
  discordTest: (): Promise<string> => ipcRenderer.invoke('jarvis:discord-test'),
  runBrief: (): Promise<string> => ipcRenderer.invoke('jarvis:run-brief'),
  openBriefRules: (): Promise<void> => ipcRenderer.invoke('jarvis:open-brief-rules'),
  briefSetup: (): Promise<string> => ipcRenderer.invoke('jarvis:brief-setup'),
  transcribe: (wav: ArrayBuffer): Promise<{ text?: string; error?: string }> => ipcRenderer.invoke('jarvis:transcribe', wav),
  voiceLog: (entry: unknown): void => ipcRenderer.send('jarvis:voice-log', entry),
  login: (): Promise<unknown> => ipcRenderer.invoke('jarvis:login'),
  loginStart: (): Promise<void> => ipcRenderer.invoke('jarvis:login-start'),
  loginCancel: (): Promise<void> => ipcRenderer.invoke('jarvis:login-cancel'),
  loginSubmitCode: (code: string): Promise<boolean> => ipcRenderer.invoke('jarvis:login-code', code),
  loginCopyLink: (): Promise<void> => ipcRenderer.invoke('jarvis:login-copy'),
  loginCheck: (): Promise<unknown> => ipcRenderer.invoke('jarvis:login-check'),
  onLogin: (cb: (s: unknown) => void): (() => void) => {
    const h = (_e: unknown, s: unknown): void => cb(s)
    ipcRenderer.on('jarvis:login-changed', h)
    return () => ipcRenderer.removeListener('jarvis:login-changed', h)
  },
  onEvent: (cb: (e: unknown) => void): (() => void) => {
    const h = (_e: unknown, ev: unknown): void => cb(ev)
    ipcRenderer.on('jarvis:event', h)
    return () => ipcRenderer.removeListener('jarvis:event', h)
  }
})
