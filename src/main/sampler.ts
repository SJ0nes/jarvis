// Copied from an earlier app. Jarvis adds groups: its
// helper processes (speech recognition, the voice) by pid, and everything else it started, found by parentage.
// Resource sampler: runs in an Electron utilityProcess so a native crash cannot take down the terminals.
// Reads per-pane usage from each pane's Job Object, per-process GPU from PDH, GPU totals from NVML.
// Any value it cannot read is reported as null with a reason code, never as a made-up number.
import koffi from 'koffi'
import type { ProcUsage, ResourceSample, SamplerConfig, Usage } from '../shared/types'

const k32 = koffi.load('kernel32.dll')
const OpenJobObjectW = k32.func('void* __stdcall OpenJobObjectW(uint32, bool, str16)')
const QueryInformationJobObject = k32.func('bool __stdcall QueryInformationJobObject(void*, int, _Out_ uint8_t*, uint32, _Out_ uint32*)')
const OpenProcess = k32.func('void* __stdcall OpenProcess(uint32, bool, uint32)')
const GetLastError = k32.func('uint32 __stdcall GetLastError()')
const ERROR_INVALID_PARAMETER = 87
const GetProcessTimes = k32.func('bool __stdcall GetProcessTimes(void*, _Out_ uint64_t*, _Out_ uint64_t*, _Out_ uint64_t*, _Out_ uint64_t*)')
const K32GetProcessMemoryInfo = k32.func('bool __stdcall K32GetProcessMemoryInfo(void*, _Out_ uint8_t*, uint32)')
const GetSystemTimes = k32.func('bool __stdcall GetSystemTimes(_Out_ uint64_t*, _Out_ uint64_t*, _Out_ uint64_t*)')
const GlobalMemoryStatusEx = k32.func('bool __stdcall GlobalMemoryStatusEx(_Inout_ uint8_t*)')
const CreateToolhelp32Snapshot = k32.func('void* __stdcall CreateToolhelp32Snapshot(uint32, uint32)')
const Process32FirstW = k32.func('bool __stdcall Process32FirstW(void*, _Inout_ uint8_t*)')
const Process32NextW = k32.func('bool __stdcall Process32NextW(void*, _Inout_ uint8_t*)')
const CloseHandle = k32.func('bool __stdcall CloseHandle(void*)')

const JOB_OBJECT_QUERY = 0x0004
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TH32CS_SNAPPROCESS = 0x2
const LOGICAL_CPUS = Number(process.env.NUMBER_OF_PROCESSORS) || 1

// ---- PDH ----
const pdh = koffi.load('pdh.dll')
const PdhOpenQueryW = pdh.func('uint32 __stdcall PdhOpenQueryW(void*, uintptr_t, _Out_ void**)')
const PdhAddEnglishCounterW = pdh.func('uint32 __stdcall PdhAddEnglishCounterW(void*, str16, uintptr_t, _Out_ void**)')
const PdhCollectQueryData = pdh.func('uint32 __stdcall PdhCollectQueryData(void*)')
const PdhGetFormattedCounterArrayW = pdh.func('uint32 __stdcall PdhGetFormattedCounterArrayW(void*, uint32, _Inout_ uint32*, _Out_ uint32*, _Out_ uint8_t*)')
const PDH_FMT_DOUBLE = 0x200
const PDH_FMT_NOCAP100 = 0x8000
const PDH_MORE_DATA = 0x800007d2

const query = [null as unknown]
const counters: Record<string, unknown> = {}
const pdhOk = PdhOpenQueryW(null, 0, query) === 0
if (pdhOk) {
  const paths: Record<string, string> = {
    gpuEngine: '\\GPU Engine(*)\\Utilization Percentage',
    vram: '\\GPU Process Memory(*)\\Dedicated Usage',
    disk: '\\PhysicalDisk(_Total)\\Disk Bytes/sec',
    net: '\\Network Interface(*)\\Bytes Total/sec',
    // Never the _Total instance: it adds the package and every core together.
    cpuPower: '\\Energy Meter(RAPL_Package0_PKG)\\Power'
  }
  for (const [k, p] of Object.entries(paths)) {
    const c = [null as unknown]
    if (PdhAddEnglishCounterW(query[0], p, 0, c) === 0) counters[k] = c[0]
  }
  PdhCollectQueryData(query[0])
}

function pdhArray(name: string): { name: string; value: number }[] | null {
  const c = counters[name]
  if (!c) return null
  const size = [0]
  const count = [0]
  if (PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, size, count, null) !== PDH_MORE_DATA) return null
  const buf = Buffer.alloc(size[0])
  if (PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, size, count, buf) !== 0) return null
  const base = BigInt(koffi.address(buf))
  const items: { name: string; value: number }[] = []
  for (let i = 0; i < count[0]; i++) {
    const o = i * 24 // { wchar_t* name; DWORD status; pad; double value } on x64
    const off = Number(buf.readBigUInt64LE(o) - base)
    let end = off
    while (buf.readUInt16LE(end) !== 0) end += 2
    if (buf.readUInt32LE(o + 8) <= 1) items.push({ name: buf.toString('utf16le', off, end), value: buf.readDoubleLE(o + 16) })
  }
  return items
}

// ---- NVML (NVIDIA only) ----
let nvml: { util: (h: unknown, out: Buffer) => number; mem: (h: unknown, out: Buffer) => number; power: (h: unknown, out: number[]) => number; handle: unknown } | null = null
try {
  const lib = koffi.load('nvml.dll')
  const init = lib.func('int nvmlInit_v2()')
  const byIndex = lib.func('int nvmlDeviceGetHandleByIndex_v2(uint32, _Out_ void**)')
  const h = [null as unknown]
  if (init() === 0 && byIndex(0, h) === 0) {
    nvml = {
      handle: h[0],
      util: lib.func('int nvmlDeviceGetUtilizationRates(void*, _Out_ uint8_t*)'),
      mem: lib.func('int nvmlDeviceGetMemoryInfo(void*, _Out_ uint8_t*)'),
      power: lib.func('int nvmlDeviceGetPowerUsage(void*, _Out_ uint32_t*)')
    }
  }
} catch {
  nvml = null
}

// ---- helpers ----
interface Prev {
  t: number
  sysBusy: number
  sysTotal: number
  procCpu: Map<number, number>
  jobCpu: Map<string, number>
  jobIo: Map<string, number>
}
let prev: Prev | null = null
const powerLog: { t: number; cpu: number | null; gpu: number | null }[] = []

function snapshot(): Map<number, { ppid: number; name: string }> {
  const out = new Map<number, { ppid: number; name: string }>()
  const snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (!snap) return out
  const e = Buffer.alloc(568)
  e.writeUInt32LE(568, 0)
  let ok = Process32FirstW(snap, e)
  while (ok) {
    const pid = e.readUInt32LE(8)
    const ppid = e.readUInt32LE(32)
    let end = 44
    while (end < 564 && e.readUInt16LE(end) !== 0) end += 2
    out.set(pid, { ppid, name: e.toString('utf16le', 44, end) })
    e.writeUInt32LE(568, 0)
    ok = Process32NextW(snap, e)
  }
  CloseHandle(snap)
  return out
}

/** 'gone': the process exited after the pid list was read, so it uses nothing and is left out (not unreadable). */
function procStats(pid: number): { cpu100ns: number; ram: number | null } | 'gone' | null {
  const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
  if (!h) return GetLastError() === ERROR_INVALID_PARAMETER ? 'gone' : null
  const c = [0], x = [0], k = [0], u = [0]
  const pmc = Buffer.alloc(72)
  pmc.writeUInt32LE(72, 0)
  const okT = GetProcessTimes(h, c, x, k, u)
  const okM = K32GetProcessMemoryInfo(h, pmc, 72)
  CloseHandle(h)
  if (!okT) return null
  return { cpu100ns: Number(k[0]) + Number(u[0]), ram: okM ? Number(pmc.readBigUInt64LE(16)) : null }
}

function jobInfo(name: string): { cpu100ns: number; io: number; active: number; pids: number[] } | null {
  const h = OpenJobObjectW(JOB_OBJECT_QUERY, false, name)
  if (!h) return null
  const acc = Buffer.alloc(96)
  const ret = [0]
  const okA = QueryInformationJobObject(h, 8, acc, 96, ret)
  const list = Buffer.alloc(16 + 8 * 1024)
  const okL = QueryInformationJobObject(h, 3, list, list.length, ret)
  CloseHandle(h)
  if (!okA) return null
  const pids: number[] = []
  if (okL) for (let i = 0; i < list.readUInt32LE(4); i++) pids.push(Number(list.readBigUInt64LE(8 + 8 * i)))
  return {
    cpu100ns: Number(acc.readBigInt64LE(0)) + Number(acc.readBigInt64LE(8)),
    io: Number(acc.readBigUInt64LE(48 + 24)) + Number(acc.readBigUInt64LE(48 + 32)),
    active: acc.readUInt32LE(40),
    pids
  }
}

const pct = (d100ns: number, dtMs: number): number => Math.max(0, Math.min(100, (d100ns / 1e4 / dtMs / LOGICAL_CPUS) * 100))

function sample(cfg: SamplerConfig): ResourceSample {
  const now = Date.now()
  if (pdhOk) PdhCollectQueryData(query[0])
  const errors: string[] = []

  // System CPU from GetSystemTimes (kernel time includes idle). Always 0–100 %.
  const idle = [0], kern = [0], user = [0]
  GetSystemTimes(idle, kern, user)
  const sysTotal = Number(kern[0]) + Number(user[0])
  const sysBusy = sysTotal - Number(idle[0])
  const dt = prev ? now - prev.t : 0

  const mem = Buffer.alloc(64)
  mem.writeUInt32LE(64, 0)
  const memOk = GlobalMemoryStatusEx(mem)
  const ramTotal = memOk ? Number(mem.readBigUInt64LE(8)) : null
  const ramUsed = memOk && ramTotal !== null ? ramTotal - Number(mem.readBigUInt64LE(16)) : null

  // Per-process GPU: busiest single engine per pid (Task Manager's rule); dedicated VRAM per pid.
  const gpuByPid = new Map<number, number>()
  const vramByPid = new Map<number, number>()
  const engines = pdhArray('gpuEngine')
  if (engines) {
    for (const it of engines) {
      const m = /pid_(\d+)_/.exec(it.name)
      if (m) gpuByPid.set(Number(m[1]), Math.max(gpuByPid.get(Number(m[1])) ?? 0, it.value))
    }
  } else errors.push('GPU-NO-COUNTERS')
  for (const it of pdhArray('vram') ?? []) {
    const m = /pid_(\d+)_/.exec(it.name)
    if (m) vramByPid.set(Number(m[1]), (vramByPid.get(Number(m[1])) ?? 0) + it.value)
  }

  const procs = snapshot()
  const procCpu = new Map<number, number>()
  const measure = (pid: number): ProcUsage | null => {
    const got = procStats(pid)
    if (got === 'gone') return null
    const st = got
    if (st) procCpu.set(pid, st.cpu100ns)
    const before = prev?.procCpu.get(pid)
    return {
      pid,
      name: procs.get(pid)?.name ?? 'n/a (PROC-ACCESS-DENIED)',
      cpu: st && before !== undefined && dt > 0 ? pct(st.cpu100ns - before, dt) : null,
      ram: st ? st.ram : null,
      gpu: gpuByPid.get(pid) ?? (engines ? 0 : null),
      vram: vramByPid.get(pid) ?? (engines ? 0 : null)
    }
  }
  const sum = (xs: (number | null)[]): number => xs.reduce<number>((a, b) => a + (b ?? 0), 0)
  // RAM of a group of processes: null when none could be read, and flagged partial when only some could.
  const ramOf = (list: ProcUsage[]): Pick<Usage, 'ram' | 'ramPartial'> => {
    const readable = list.filter((x) => x.ram !== null)
    if (list.length > 0 && readable.length === 0) return { ram: null, ramPartial: false }
    return { ram: sum(readable.map((x) => x.ram)), ramPartial: readable.length < list.length }
  }

  // Panes: CPU time and I/O from job accounting (includes short-lived processes); live processes from the job's pid list.
  const jobCpu = new Map<string, number>()
  const jobIo = new Map<string, number>()
  const attributed = new Set<number>()
  const panes: Record<string, Usage> = {}
  for (const p of cfg.panes) {
    const j = jobInfo(p.job)
    if (!j) {
      panes[p.id] = { cpu: null, ram: null, gpu: null, vram: null, io: null, procs: null, processes: [], error: 'JOB-UNREADABLE' }
      continue
    }
    jobCpu.set(p.id, j.cpu100ns)
    jobIo.set(p.id, j.io)
    const list = j.pids.map(measure).filter((x): x is ProcUsage => x !== null)
    j.pids.forEach((pid) => attributed.add(pid))
    const cpuBefore = prev?.jobCpu.get(p.id)
    const ioBefore = prev?.jobIo.get(p.id)
    panes[p.id] = {
      cpu: cpuBefore !== undefined && dt > 0 ? pct(j.cpu100ns - cpuBefore, dt) : null,
      ...ramOf(list),
      gpu: engines ? Math.min(100, sum(list.map((x) => x.gpu))) : null,
      vram: engines ? sum(list.map((x) => x.vram)) : null,
      io: ioBefore !== undefined && dt > 0 ? Math.max(0, ((j.io - ioBefore) * 1000) / dt) : null,
      procs: j.active,
      processes: list.sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))
    }
  }

  // This app: Electron's own processes plus the console hosts it started for the panes.
  const appPids = new Set(cfg.appPids)
  for (const [pid, info] of procs) {
    if (info.ppid === cfg.mainPid && /^(conhost|OpenConsole)\.exe$/i.test(info.name)) appPids.add(pid)
  }
  const appList = [...appPids].filter((pid) => !attributed.has(pid)).map(measure).filter((x): x is ProcUsage => x !== null)
  appList.forEach((x) => attributed.add(x.pid))

  // Jarvis's helpers: each named group is its pids and everything they started; then whatever else Jarvis's main
  // process started that no group or session claimed (a morning brief's run, a one-off script).
  const children = new Map<number, number[]>()
  for (const [pid, info] of procs) children.set(info.ppid, [...(children.get(info.ppid) ?? []), pid])
  const tree = (roots: number[]): number[] => {
    const out: number[] = []
    const stack = [...roots]
    while (stack.length) {
      const pid = stack.pop()!
      if (attributed.has(pid) || out.includes(pid) || !procs.has(pid)) continue
      out.push(pid)
      stack.push(...(children.get(pid) ?? []))
    }
    return out
  }
  const groups: Record<string, Usage> = {}
  const groupOf = (pids: number[]): Usage => {
    const list = pids.map(measure).filter((x): x is ProcUsage => x !== null)
    pids.forEach((pid) => attributed.add(pid))
    return {
      cpu: prev ? sum(list.map((x) => x.cpu)) : null,
      ...ramOf(list),
      gpu: engines ? Math.min(100, sum(list.map((x) => x.gpu))) : null,
      vram: engines ? sum(list.map((x) => x.vram)) : null,
      io: null,
      procs: list.length,
      processes: list.sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))
    }
  }
  for (const g of cfg.groups ?? []) groups[g.id] = groupOf(tree(g.pids))
  const rest = tree(children.get(cfg.mainPid) ?? []).filter((pid) => !/^(conhost|OpenConsole)\.exe$/i.test(procs.get(pid)?.name ?? ''))
  if (rest.length) groups.helpers = groupOf(rest)

  // Everything else: the rest of the PC, with its busiest processes.
  const others: ProcUsage[] = []
  for (const pid of procs.keys()) {
    if (pid === 0 || attributed.has(pid)) continue
    const m = measure(pid)
    if (m) others.push(m)
  }
  others.sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))

  const systemCpu = prev && dt > 0 ? Math.max(0, Math.min(100, ((sysBusy - prev.sysBusy) / (sysTotal - prev.sysTotal)) * 100)) : null
  const paneCpu = sum(Object.values(panes).map((u) => u.cpu))
  const appCpu = prev ? sum(appList.map((x) => x.cpu)) : null

  let gpu: number | null = null
  let vramUsed: number | null = null
  let vramTotal: number | null = null
  if (nvml) {
    const ub = Buffer.alloc(8)
    const mb = Buffer.alloc(24)
    if (nvml.util(nvml.handle, ub) === 0) gpu = ub.readUInt32LE(0)
    if (nvml.mem(nvml.handle, mb) === 0) {
      vramTotal = Number(mb.readBigUInt64LE(0))
      vramUsed = Number(mb.readBigUInt64LE(16))
    }
  } else errors.push('NVML-MISSING')

  // ---- power: CPU package (RAPL, mW) and GPU board (NVML, mW) ----
  const cpuMw = pdhArray('cpuPower')?.[0]?.value
  const cpuWatts = cpuMw != null && cpuMw > 0 ? cpuMw / 1000 : null
  if (cpuWatts === null) errors.push('PWR-NO-METER')
  let gpuWatts: number | null = null
  if (nvml) {
    const mw = [0]
    if (nvml.power(nvml.handle, mw) === 0) gpuWatts = mw[0] / 1000
  }
  // Idle baseline: the lowest reading of the last 30 minutes. Only power above it is shared out,
  // so idle panes are not charged for the PC simply being on.
  powerLog.push({ t: now, cpu: cpuWatts, gpu: gpuWatts })
  while (powerLog.length && now - powerLog[0].t > 30 * 60 * 1000) powerLog.shift()
  const minOf = (k: 'cpu' | 'gpu'): number | null => {
    const v = powerLog.map((x) => x[k]).filter((x): x is number => x !== null)
    return v.length ? Math.min(...v) : null
  }
  // A baseline needs a few minutes of readings to mean anything; until then per-pane watts stay n/a.
  const baselineReady = powerLog.length > 0 && now - powerLog[0].t >= 5 * 60 * 1000
  const cpuIdle = baselineReady ? minOf('cpu') : null
  const gpuIdle = baselineReady ? minOf('gpu') : null
  const cpuActive = cpuWatts !== null && cpuIdle !== null ? Math.max(0, cpuWatts - cpuIdle) : null
  const gpuActive = gpuWatts !== null && gpuIdle !== null ? Math.max(0, gpuWatts - gpuIdle) : null
  const gpuSum = (engines ? sum(Object.values(panes).map((u) => u.gpu)) : 0) + (engines ? sum(appList.map((x) => x.gpu)) + sum(others.map((x) => x.gpu)) : 0)
  const cpuBusy = systemCpu ?? null
  const share = (u: Usage): number | null => {
    if (cpuActive === null && gpuActive === null) return null
    const c = cpuActive !== null && cpuBusy && u.cpu !== null ? (u.cpu / cpuBusy) * cpuActive : 0
    const g = gpuActive !== null && gpuSum > 0 && u.gpu !== null ? (u.gpu / gpuSum) * gpuActive : 0
    return c + g
  }
  for (const u of Object.values(panes)) u.watts = share(u)

  const result: ResourceSample = {
    t: now,
    system: {
      // Busy time across all cores, the same basis as the pane rows, so the rows add up to this figure.
      // Not "% Processor Utility": that scales by turbo clock and reads above 100 %.
      cpu: systemCpu,
      ramUsed,
      ramTotal,
      gpu,
      vramUsed,
      vramTotal,
      disk: pdhArray('disk')?.[0]?.value ?? null,
      net: (() => {
        const n = pdhArray('net')
        return n ? n.reduce((a, b) => a + b.value, 0) : null
      })(),
      cpuWatts,
      gpuWatts,
      cpuIdleWatts: cpuIdle,
      gpuIdleWatts: gpuIdle,
      cores: LOGICAL_CPUS
    },
    panes,
    groups,
    app: {
      cpu: appCpu,
      ...ramOf(appList),
      gpu: engines ? Math.min(100, sum(appList.map((x) => x.gpu))) : null,
      vram: engines ? sum(appList.map((x) => x.vram)) : null,
      io: null,
      procs: appList.length,
      processes: appList
    },
    other: {
      cpu: systemCpu !== null && appCpu !== null ? Math.max(0, systemCpu - paneCpu - appCpu - sum(Object.values(groups).map((u) => u.cpu))) : null,
      ram: ramUsed !== null ? Math.max(0, ramUsed - sum(Object.values(panes).map((u) => u.ram)) - sum(appList.map((x) => x.ram)) - sum(Object.values(groups).map((u) => u.ram))) : null,
      gpu: engines ? Math.min(100, sum(others.map((x) => x.gpu))) : null,
      vram: engines ? sum(others.map((x) => x.vram)) : null,
      io: null,
      procs: others.length,
      processes: others.slice(0, 5)
    },
    errors
  }
  prev = { t: now, sysBusy, sysTotal, procCpu, jobCpu, jobIo }
  return result
}

// ---- loop ----
let config: SamplerConfig = { mainPid: 0, appPids: [], panes: [], groups: [], intervalMs: 5000 }
let timer: ReturnType<typeof setTimeout> | undefined

function tick(): void {
  try {
    process.parentPort.postMessage({ type: 'sample', data: sample(config) })
  } catch (err) {
    process.parentPort.postMessage({ type: 'error', message: String(err) })
  }
  timer = setTimeout(tick, config.intervalMs)
}

process.parentPort.on('message', (e: { data: { type: string; config?: SamplerConfig } }) => {
  if (e.data.type === 'config' && e.data.config) {
    const first = config.mainPid === 0
    const faster = e.data.config.intervalMs < config.intervalMs
    config = e.data.config
    if (first || faster) {
      clearTimeout(timer)
      tick()
    }
  }
})
