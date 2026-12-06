// Copied from an earlier app.
// Windows Job Objects via koffi: one job per pane, so every process a pane starts can be listed, measured and ended.
// No breakaway flags and no KILL_ON_JOB_CLOSE (see the earlier app's resource monitor notes).
import koffi from 'koffi'

const k32 = koffi.load('kernel32.dll')
const CreateJobObjectW = k32.func('void* __stdcall CreateJobObjectW(void*, str16)')
const OpenProcess = k32.func('void* __stdcall OpenProcess(uint32, bool, uint32)')
const AssignProcessToJobObject = k32.func('bool __stdcall AssignProcessToJobObject(void*, void*)')
const QueryInformationJobObject = k32.func(
  'bool __stdcall QueryInformationJobObject(void*, int, _Out_ uint8_t*, uint32, _Out_ uint32*)'
)
const TerminateJobObject = k32.func('bool __stdcall TerminateJobObject(void*, uint32)')
const QueryFullProcessImageNameW = k32.func(
  'bool __stdcall QueryFullProcessImageNameW(void*, uint32, _Out_ uint16_t*, _Inout_ uint32*)'
)
const CloseHandle = k32.func('bool __stdcall CloseHandle(void*)')
const GetLastError = k32.func('uint32 __stdcall GetLastError()')

const PROCESS_TERMINATE = 0x0001
const PROCESS_SET_QUOTA = 0x0100
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const JobObjectBasicProcessIdList = 3

export interface Job {
  handle: unknown
  name: string
}

export function createJob(name: string): Job {
  const handle = CreateJobObjectW(null, name)
  if (!handle) throw new Error(`CreateJobObject failed (${GetLastError()})`)
  return { handle, name }
}

/** Returns false if the process could not be added (it then runs untracked). */
export function assignProcess(job: Job, pid: number): boolean {
  const h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
  if (!h) return false
  const ok = AssignProcessToJobObject(job.handle, h)
  CloseHandle(h)
  return ok
}

export function jobPids(job: Job): number[] {
  const buf = Buffer.alloc(16 + 8 * 1024)
  const ret = [0]
  if (!QueryInformationJobObject(job.handle, JobObjectBasicProcessIdList, buf, buf.length, ret)) return []
  const n = buf.readUInt32LE(4)
  const pids: number[] = []
  for (let i = 0; i < n; i++) pids.push(Number(buf.readBigUInt64LE(8 + 8 * i)))
  return pids
}

export function processName(pid: number): string {
  const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
  if (!h) return 'n/a (PROC-ACCESS-DENIED)'
  const buf = new Uint16Array(1024)
  const len = [buf.length]
  const ok = QueryFullProcessImageNameW(h, 0, buf, len)
  CloseHandle(h)
  if (!ok) return 'n/a (PROC-ACCESS-DENIED)'
  const full = String.fromCharCode(...buf.subarray(0, len[0]))
  return full.split('\\').pop() ?? full
}

export function terminateJob(job: Job): void {
  TerminateJobObject(job.handle, 1)
}

export function closeJob(job: Job): void {
  CloseHandle(job.handle)
}

const SetInformationJobObject = k32.func('bool __stdcall SetInformationJobObject(void*, int, uint8_t*, uint32)')
const JobObjectExtendedLimitInformation = 9
const JobObjectCpuRateControlInformation = 15
const JOB_OBJECT_LIMIT_JOB_MEMORY = 0x200
const JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1
const JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4

/**
 * Caps a pane's whole process tree. cpuPercent is a share of the whole PC (1-100), or null for no cap.
 * memoryBytes caps committed memory for the tree; allocations beyond it fail, so programs may stop.
 */
export function setLimits(job: Job, cpuPercent: number | null, memoryBytes: number | null): boolean {
  const cpu = Buffer.alloc(8)
  if (cpuPercent !== null) {
    cpu.writeUInt32LE(JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, 0)
    cpu.writeUInt32LE(Math.round(Math.min(100, Math.max(1, cpuPercent)) * 100), 4)
  }
  const okCpu = SetInformationJobObject(job.handle, JobObjectCpuRateControlInformation, cpu, 8)
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144 bytes on x64): LimitFlags at 16, JobMemoryLimit at 120.
  const ext = Buffer.alloc(144)
  if (memoryBytes !== null) {
    ext.writeUInt32LE(JOB_OBJECT_LIMIT_JOB_MEMORY, 16)
    ext.writeBigUInt64LE(BigInt(Math.round(memoryBytes)), 120)
  }
  const okMem = SetInformationJobObject(job.handle, JobObjectExtendedLimitInformation, ext, 144)
  return okCpu && okMem
}
