// Types shared by Jarvis's main process, preload and window.

/** A session's state, from Claude Code's hooks. 'needs' = waiting for an answer. */
export type PaneStatus = 'working' | 'needs' | 'done' | 'idle'

/**
 * Outcome of connecting a session to Remote Control. 'active' means only that the local Claude Code process
 * says it connected; nothing can check the Claude app's side.
 */
export type RemoteResult = 'active' | 'failed' | 'busy' | 'timeout' | 'closed'

export interface StatusUpdate {
  id: string
  status: PaneStatus
  /** Task title: the first prompt the session received. */
  title?: string
  /** What the session asked, for needs-you events. */
  message?: string
  /** Claude Code session id. */
  sessionId?: string
  /** Background shells and agents still running after the turn ended (Claude Code's `background_tasks`). */
  background?: number
  /** The session's last turn has ended (Stop), even if background tasks keep its status 'working'. */
  turnEnded?: boolean
}

export interface PlanLimit {
  /** 0-100, above 100 once exceeded */
  usedPct: number
  /** epoch ms, null if not given */
  resetsAt: number | null
}

/** Plan-limit readings from Claude Code's status line. null until one arrives: shown as n/a (LIMIT-NO-READING). */
export interface ClaudeUsage {
  limits: { fiveHour: PlanLimit | null; sevenDay: PlanLimit | null; at: number } | null
}

/** The resource hold (src/main/resourceWatch.ts): whether new leads and heavy runs are waiting for the PC. */
export interface ResourceState {
  held: boolean
  /** Why it is held; '' when it is not. */
  reason: string
  freeGb: number | null
  cpuPercent: number | null
  /** Why a value is null; '' when both were read. */
  note: string
}

// ---- Resource monitor (copied from an earlier app, plus groups) ----

export interface ProcUsage {
  pid: number
  name: string
  /** % of the whole machine, like Task Manager */
  cpu: number | null
  /** working set, bytes */
  ram: number | null
  /** % of the busiest GPU engine */
  gpu: number | null
  /** dedicated VRAM, bytes */
  vram: number | null
}

export interface Usage {
  cpu: number | null
  ram: number | null
  gpu: number | null
  vram: number | null
  /** read + write bytes per second (files, pipes and sockets) */
  io: number | null
  procs: number | null
  processes: ProcUsage[]
  /** Estimated share of CPU + GPU power above idle, in watts. */
  watts?: number | null
  /** Some processes could not be read (PROC-ACCESS-DENIED): ram adds up only the readable ones. */
  ramPartial?: boolean
  error?: string
}

export interface ResourceSample {
  t: number
  system: {
    cpu: number | null
    ramUsed: number | null
    ramTotal: number | null
    gpu: number | null
    vramUsed: number | null
    vramTotal: number | null
    /** bytes per second */
    disk: number | null
    net: number | null
    cpuWatts: number | null
    gpuWatts: number | null
    cpuIdleWatts: number | null
    gpuIdleWatts: number | null
    cores: number
  }
  /** Jarvis's Claude sessions, by session id, read from their Job Objects. */
  panes: Record<string, Usage>
  /** Jarvis's helpers: speech recognition, the voice, and other processes it started ("helpers"). */
  groups: Record<string, Usage>
  /** The Jarvis window itself (Electron). */
  app: Usage
  other: Usage
  /** reason codes for anything unavailable, e.g. NVML-MISSING */
  errors: string[]
}

export interface SamplerConfig {
  mainPid: number
  appPids: number[]
  panes: { id: string; job: string }[]
  /** Named helper processes, measured with everything they started. */
  groups: { id: string; pids: number[] }[]
  intervalMs: number
}
