// Voice, all offline. Out: a Windows voice renders each reply to a WAV the window plays itself, so the orb can
// follow its real loudness (Phase 1). In: push-to-talk recordings go to a local Whisper model kept loaded in
// voice/server.py. No keys and no cloud.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Windows PowerShell 5.1 (never the Store pwsh). The text arrives on stdin, so nothing in it is ever parsed as code.
const SPEAK_PS1 = `param([string]$Out, [string]$Voice)
[Console]::InputEncoding = [Text.Encoding]::UTF8
$text = [Console]::In.ReadToEnd()
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { try { $s.SelectVoice($Voice) } catch {} }
$s.Rate = 1
$s.SetOutputToWaveFile($Out)
$s.Speak($text)
$s.Dispose()
`

const workDir = (): string => {
  const d = join(tmpdir(), 'jarvis-voice')
  mkdirSync(d, { recursive: true })
  return d
}

/** Speech for spoken output: no markdown, links or code, which read badly aloud. */
export function speakable(text: string): string {
  return text
    .replace(/^\s*Show:\s*\S+\s*$/gim, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/[*_#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200)
}

let speakSeq = 0

/** Renders text to WAV bytes with a Windows (SAPI) voice; empty = the system default. */
export function speakSapi(text: string, voice = ''): Promise<Buffer> {
  const dir = workDir()
  const script = join(dir, 'speak.ps1')
  if (!existsSync(script)) writeFileSync(script, SPEAK_PS1, 'utf8')
  const out = join(dir, `say-${process.pid}-${++speakSeq}.wav`)
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Out', out, '-Voice', voice], {
      windowsHide: true
    })
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    p.on('error', reject)
    p.on('close', (code) => {
      try {
        if (code !== 0 || !existsSync(out)) return reject(new Error(`voice failed (${code}): ${err.slice(0, 200)}`))
        const wav = readFileSync(out)
        rmSync(out, { force: true })
        resolve(wav)
      } catch (e) {
        reject(e as Error)
      }
    })
    p.stdin.end(speakable(text), 'utf8')
  })
}

/** The voice venv's Python, if the user has set it up (voice/requirements.txt). */
export function whisperPython(repoDir: string, configured?: string): string | null {
  const candidates = [configured, join(repoDir, '.venv-voice', 'Scripts', 'python.exe')].filter(Boolean) as string[]
  return candidates.find((p) => existsSync(p)) ?? null
}

/** A local Whisper server, started on first use and kept loaded. */
export function createListener(repoDir: string, python: string | null) {
  let proc: ChildProcessWithoutNullStreams | null = null
  let ready: Promise<void> | null = null
  let buffer = ''
  const waiting: ((line: Record<string, unknown>) => void)[] = []
  let seq = 0

  function boot(): Promise<void> {
    if (ready) return ready
    if (!python) return Promise.reject(new Error('n/a (NO-WHISPER): set up voice/requirements.txt in .venv-voice'))
    ready = new Promise((resolve, reject) => {
      proc = spawn(python, [join(repoDir, 'voice', 'server.py')], { cwd: join(repoDir, 'voice'), windowsHide: true })
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (d: string) => {
        buffer += d
        let i
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i).trim()
          buffer = buffer.slice(i + 1)
          if (!line) continue
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if (msg.ready) resolve()
          else waiting.shift()?.(msg)
        }
      })
      proc.on('error', (e) => reject(e))
      proc.on('close', () => {
        proc = null
        ready = null
        while (waiting.length) waiting.shift()?.({ error: 'the Whisper server stopped' })
      })
    })
    return ready
  }

  return {
    /** The helper's process id while it runs, for the resource monitor. */
    pid: (): number | null => proc?.pid ?? null,
    /** Starts loading the model early so the first recording is quick. */
    warm: (): void => void boot().catch(() => {}),
    async transcribe(wav: Buffer): Promise<string> {
      await boot()
      const file = join(workDir(), `heard-${process.pid}-${++seq}.wav`)
      writeFileSync(file, wav)
      const reply = await new Promise<Record<string, unknown>>((resolve) => {
        waiting.push(resolve)
        proc!.stdin.write(file + '\n')
      })
      rmSync(file, { force: true })
      if (reply.error) throw new Error(String(reply.error))
      return String(reply.text ?? '')
    },
    stop: (): void => {
      proc?.stdin.end()
      proc?.kill()
    }
  }
}

export interface VoiceOption {
  /** "kokoro:bm_george" or "sapi:Microsoft Hazel Desktop" ("sapi:" alone = the Windows default). */
  id: string
  label: string
  note: string
  ready: boolean
}

/** British male Kokoro voices first: the closest free, local match to a calm British AI butler. */
const KOKORO: [string, string][] = [
  ['bm_george', 'George'],
  ['bm_lewis', 'Lewis'],
  ['bm_daniel', 'Daniel'],
  ['bm_fable', 'Fable']
]

const hasModel = (repoDir: string, file: string): boolean => existsSync(join(repoDir, 'voice', 'models', file))

/** One Kokoro server process. Replies come back in order, so each keeps its own queue. */
interface TtsServer {
  child?: ChildProcessWithoutNullStreams
  waiting: ((line: Record<string, unknown>) => void)[]
  /** Resolves at the ready line, rejects if the process errors or exits before that. */
  ready: Promise<void>
  up: boolean
  /** Takes no new requests; its stdin closes once the pending ones are answered. */
  retiring: boolean
  stopped: boolean
}

/** Every voice Jarvis can speak with, the local Kokoro model first, then the Windows voices. */
export function createVoices(repoDir: string, python: string | null) {
  /** The servers that may take requests, loading or ready. */
  let cpu: TtsServer | null = null
  let gpu: TtsServer | null = null
  /** Every process not yet closed, so stop() reaches a retiring one too. */
  const live = new Set<TtsServer>()
  let seq = 0
  let gpuFailed = false
  /** The optional GPU venv's Python (voice/requirements-gpu.txt), used only with the fp32 model beside it. */
  const gpuPython = (): string | null => {
    const py = join(repoDir, '.venv-kokoro-gpu', 'Scripts', 'python.exe')
    return !gpuFailed && existsSync(py) && hasModel(repoDir, 'kokoro-v1.0.onnx') ? py : null
  }
  const plainPython = (): string | null => (hasModel(repoDir, 'kokoro-v1.0.int8.onnx') ? python : null)
  const kokoroReady = (): boolean => hasModel(repoDir, 'voices-v1.0.bin') && (gpuPython() ?? plainPython()) !== null

  /** The server new requests go to: the GPU one once it is ready, else the CPU one. */
  const inUse = (): TtsServer | null => (gpu?.up ? gpu : cpu?.up ? cpu : null)

  function retire(server: TtsServer): void {
    server.retiring = true
    if (!server.waiting.length) server.child?.stdin.end()
  }

  /** Drops a server that failed or exited by itself. A GPU one is not tried again while the voice venv can serve. */
  function lost(server: TtsServer, why: string): void {
    if (server === cpu) cpu = null
    if (server !== gpu) return
    gpu = null
    if (server.up && !plainPython()) return
    gpuFailed = true
    console.warn(`Kokoro's GPU server ${server.up ? 'died' : 'did not start'} (${why}); using the voice venv.`)
  }

  function launch(py: string): TtsServer {
    const server: TtsServer = { waiting: [], ready: Promise.resolve(), up: false, retiring: false, stopped: false }
    live.add(server)
    server.ready = new Promise((resolve, reject) => {
      const child = spawn(py, [join(repoDir, 'voice', 'tts_server.py')], { cwd: join(repoDir, 'voice'), windowsHide: true })
      server.child = child
      let buffer = ''
      // ONNX Runtime logs here; a pipe nobody reads fills up and stalls the server.
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d: string) => {
        buffer += d
        let i
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i).trim()
          buffer = buffer.slice(i + 1)
          if (!line) continue
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if (msg.ready) {
            server.up = true
            if (server === gpu && cpu) {
              retire(cpu)
              cpu = null
            }
            resolve()
          } else {
            server.waiting.shift()?.(msg)
            if (server.retiring) retire(server)
          }
        }
      })
      child.on('error', reject)
      child.on('close', (code) => {
        live.delete(server)
        if (!server.up) reject(new Error(`the voice server exited before it was ready (${code})`))
        else if (!server.stopped) lost(server, `exit ${code}`)
        while (server.waiting.length) server.waiting.shift()?.({ error: 'the voice server stopped' })
      })
    })
    // Registered before any request waits on it, so a failed server is dropped before they hear of it.
    server.ready.catch((e: Error) => {
      if (!server.child) live.delete(server)
      if (!server.stopped) lost(server, e.message)
    })
    return server
  }

  /** Resolves once some server can take a request, starting them if none is running. */
  async function boot(): Promise<void> {
    if (inUse()) return
    if (!gpu && !cpu) {
      if (!kokoroReady()) throw new Error('n/a (NO-KOKORO): voice/models or the voice venv is missing')
      const fast = gpuPython()
      const plain = plainPython()
      if (fast) gpu = launch(fast)
      if (plain) cpu = launch(plain)
    }
    // Whichever is ready first; it fails only when every server has.
    await Promise.any([gpu, cpu].flatMap((s) => (s ? [s.ready] : []))).catch((e: AggregateError) => {
      throw e.errors.at(-1)
    })
  }

  async function speakKokoro(text: string, voice: string): Promise<Buffer> {
    await boot()
    const server = inUse()
    if (!server) throw new Error('the voice server stopped')
    const out = join(workDir(), `kokoro-${process.pid}-${++seq}.wav`)
    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      server.waiting.push(resolve)
      server.child!.stdin.write(JSON.stringify({ text: speakable(text), voice, out }) + '\n')
    })
    if (reply.error) throw new Error(String(reply.error))
    const wav = readFileSync(out)
    rmSync(out, { force: true })
    return wav
  }

  return {
    /** The process id of the server in use (or still loading), for the resource monitor. */
    pid: (): number | null => (inUse() ?? cpu ?? gpu)?.child?.pid ?? null,
    list(): VoiceOption[] {
      const k = kokoroReady()
      return [
        ...KOKORO.map(([v, name]) => ({ id: `kokoro:${v}`, label: name, note: 'British male, Kokoro (local).', ready: k })),
        { id: 'sapi:Microsoft Hazel Desktop', label: 'Hazel', note: 'British female, Windows voice.', ready: true },
        { id: 'sapi:', label: 'Windows default', note: 'Whatever Windows speaks with.', ready: true }
      ]
    },
    /** The voice to use when the profile names none: George when Kokoro is set up, else the Windows default. */
    fallback: (): string => (kokoroReady() ? 'kokoro:bm_george' : 'sapi:'),
    warm: (): void => void boot().catch(() => {}),
    speak(text: string, id: string): Promise<Buffer> {
      if (id.startsWith('kokoro:')) return speakKokoro(text, id.slice(7))
      return speakSapi(text, id.startsWith('sapi:') ? id.slice(5) : id)
    },
    stop: (): void => {
      cpu = gpu = null
      for (const server of live) {
        server.stopped = true
        server.child?.stdin.end()
        server.child?.kill()
      }
    }
  }
}
