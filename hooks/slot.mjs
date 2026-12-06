// The test queue: only so many heavy check, test, build and bare install runs go at once across all leads (JARVIS_HEAVY_RUNS).
//   node slot.mjs --hook             PreToolUse: sends a lead back to run a heavy command through the wrapper.
//   node slot.mjs <program> <args>   Waits for one of the slots, runs the program, exits with its code.
// The wrapper takes heavy runs only, so it can never carry another command past the always-ask guard.
import { spawn, spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** cmd.exe rereads these even inside quotes, so the wrapper takes no argument that holds one. */
const UNSAFE = /["%!^\r\n]/

const QUIET = new Set(['-s', '--silent', '--if-present'])
const NPX = new Set(['-y', '--yes', '--no', '--no-install'])
const UV = new Set(['--frozen', '--locked', '--no-sync'])
const NODE_VALUE = new Set(['-r', '--require', '--import', '--loader', '--env-file', '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-timeout', '--test-shard', '--conditions'])

const after = (words, i, skip) => {
  while (skip.has(words[i])) i++
  return words.slice(i)
}
const isGlob = (a) => /[*?{]/.test(a)
/** Whether the run names the test files it wants, and so is a small one. */
const targeted = (args) => args.some((a) => !a.startsWith('-') && /(\.(test|spec)\.[cm]?[jt]sx?|\.py)(:.*)?$/i.test(a)) && !args.some((a) => !a.startsWith('-') && isGlob(a))

function heavyNode(args) {
  let testing = false
  const files = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^(-e|-p|-pe|--eval|--print)(=|$)/.test(a)) return false
    if (a === '--test') testing = true
    else if (NODE_VALUE.has(a)) i++
    else if (!a.startsWith('-')) {
      if (!testing) return false // a script: what follows is its own
      files.push(a)
    }
  }
  return testing && (files.some(isGlob) || !files.some((f) => /\.[cm]?[jt]sx?$/i.test(f)))
}

/** Whether every word is a flag, so no package is named (a bare `--` ends the flags). */
const flagsOnly = (args) => args.every((a) => a.startsWith('-') && a !== '--')

/** Whether one command, already split into words, is a heavy run. */
function heavyWords(words) {
  const name = (words[0] ?? '').toLowerCase().replace(/\.(cmd|exe)$/, '')
  const rest = words.slice(1)
  switch (name) {
    case 'npx': return heavyWords(after(words, 1, NPX))
    case 'uv': return (words[1] === 'sync' && flagsOnly(words.slice(2))) || (words[1] === 'run' && heavyWords(after(words, 2, UV)))
    case 'npm':
    case 'pnpm':
    case 'yarn': {
      let left = after(words, 1, QUIET)
      // A bare install (no package names) is heavy; one that names a package is not, so the wrapper never adds a dependency.
      if (name === 'npm' && left[0] === 'ci') return flagsOnly(left.slice(1))
      if (/^(install|i)$/.test(left[0] ?? '') && (name !== 'yarn' || left[0] === 'install')) return flagsOnly(left.slice(1))
      if (name === 'yarn' && flagsOnly(left)) return true
      if (left[0] === 'run') left = after(left, 1, QUIET)
      // Arguments after `--` do not make it small: a script that names its own glob still runs everything.
      return /^(test|t|check|build|e2e|(test|build):[\w:.-]+)$/.test(left[0] ?? '')
    }
    case 'python':
    case 'python3':
    case 'py': return words[1] === '-m' && words[2] === 'pytest' && !targeted(words.slice(3))
    case 'vitest':
    case 'jest':
    case 'pytest': return !targeted(rest)
    case 'playwright': return words[1] === 'test' && !targeted(words.slice(2))
    case 'cargo': return words[1] === 'test' || words[1] === 'build'
    case 'go': return words[1] === 'test'
    case 'electron-vite': return words[1] === 'build'
    case 'node': return heavyNode(rest)
    default: return false
  }
}

/** The command without the bodies of heredocs and PowerShell here-strings: those are text, not commands. */
function withoutBodies(command) {
  const out = []
  const ends = []
  for (const line of command.split(/\r?\n/)) {
    if (ends.length) {
      const m = ends[0].exec(line)
      if (!m) continue
      ends.shift()
      // A here-string's closing mark can be followed by more of the command.
      if (m[1]) out.push(m[1] + line.slice(m[0].length))
      continue
    }
    const here = /@(['"])\s*$/.exec(line)
    if (here) {
      ends.push(new RegExp(`^(${here[1]})@`))
      out.push(line.slice(0, here.index) + here[1])
      continue
    }
    for (const m of line.matchAll(/(?<!<)<<(?!<)(-?)\s*\\?['"]?([A-Za-z_][\w-]*)/g)) ends.push(new RegExp(`^${m[1] ? '\\t*' : ''}${m[2]}$`))
    out.push(line)
  }
  return out.join('\n')
}

/** The commands in a shell line, each as its words: split at && || ; | & and newlines outside quotes; redirections dropped. */
function segments(command) {
  const text = withoutBodies(command)
  const all = []
  let words = []
  let word = null
  let redirected = false
  const endWord = () => {
    if (word !== null && !redirected) words.push(word)
    if (word !== null) redirected = false
    word = null
  }
  const endSegment = () => {
    endWord()
    redirected = false
    if (words.length) all.push(words)
    words = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "'" || c === '"') {
      let j = i + 1
      let inside = ''
      for (; j < text.length && text[j] !== c; j++) {
        if (c === '"' && text[j] === '\\' && (text[j + 1] === '"' || text[j + 1] === '\\')) j++
        inside += text[j]
      }
      word = (word ?? '') + inside
      i = j
    } else if (c === '\\' && /["';&|<>#\n]/.test(text[i + 1] ?? '')) {
      if (text[++i] === '\n') endWord()
      else word = (word ?? '') + text[i]
    } else if (c === ' ' || c === '\t') endWord()
    else if (c === '>' || c === '<' || (c === '&' && text[i + 1] === '>')) {
      if (word !== null && /^\d$/.test(word)) word = null
      endWord()
      while (/[<>&]/.test(text[i + 1] ?? '')) i++
      redirected = true
    } else if (c === '\n' || c === ';' || c === '|' || c === '&') endSegment()
    else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else word = (word ?? '') + c
  }
  endSegment()
  return all
}

/** The heavy runs in this shell line that are not already going through the wrapper, each as its words. */
function heavySegments(command) {
  return segments(String(command)).flatMap((words) => {
    const start = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w))
    return start >= 0 && heavyWords(words.slice(start)) ? [words.slice(start)] : []
  })
}

export const isHeavy = (command) => heavySegments(command).length > 0

const cap = () => Math.floor(Number(process.env.JARVIS_HEAVY_RUNS)) || 0

function hook() {
  let raw = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => (raw += c))
  process.stdin.on('end', async () => {
    try {
      const event = JSON.parse(raw)
      if (cap() < 1 || !['Bash', 'PowerShell'].includes(event?.tool_name)) return
      const heavy = heavySegments(event.tool_input?.command ?? '')
      // A run the wrapper would refuse for its arguments could never be run at all if it were sent there.
      if (!heavy.length || heavy.some((words) => words.slice(1).some((a) => UNSAFE.test(a)))) return
      // What the guard asks the user about is left to the guard: it runs on this same call, and a deny here would
      // waste the user's one-time yes (the wrapped rerun is a different text, so they would be asked again).
      const { needsUser, readRules } = await import('./guard.mjs')
      if (needsUser(event.tool_name, event.tool_input, readRules(process.env.JARVIS_RULES))) return
      const wrap = `node "${fileURLToPath(import.meta.url).replace(/\\/g, '/')}"`
      const reason = `This is NOT a guard refusal and needs no approval: it is the test queue, which lets only ${cap()} heavy check, test or build runs go at once. Run the command again with each heavy segment prefixed ${wrap} (directly before the program name, after any VAR=x), and keep glob patterns in quotes. It waits for its turn, so set the timeout to 600000, or use run_in_background for longer runs.`
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }))
    } catch {
      // The queue never gets in the way: anything it cannot read runs as it is.
    }
  })
}

/** Whether Jarvis is holding new heavy runs: its hold file exists and was refreshed in the last 15 s, so a dead or
 * closed Jarvis never blocks. Any file error means no. */
function held() {
  try {
    return Math.abs(Date.now() - statSync(process.env.JARVIS_HEAVY_HOLD).mtimeMs) < 15_000
  } catch {
    return false
  }
}

/** One of n named pipes, held until this process ends; null when slots cannot be made at all. */
async function takeSlot(n) {
  const prefix = process.env.JARVIS_SLOT_PIPE || '\\\\.\\pipe\\jarvis-heavy-'
  for (let told = false, toldHeld = false; ; ) {
    // No slot is taken during a hold, also by a run that was already waiting for one.
    if (held()) {
      if (!toldHeld) process.stderr.write('Test queue: the PC is being held (short of resources); waiting until Jarvis lifts the hold. For a long wait, rerun with run_in_background.\n')
      toldHeld = true
      await new Promise((done) => setTimeout(done, 1000))
      continue
    }
    for (let k = 1; k <= n; k++) {
      const server = createServer((c) => c.destroy())
      const failed = await new Promise((done) => {
        server.once('error', done)
        server.listen(prefix + k, () => done(null))
      })
      if (!failed) return server
      if (failed.code !== 'EADDRINUSE') return null
    }
    if (!told) process.stderr.write(`Test queue: all ${n} slots are busy; waiting for a turn.\n`)
    told = true
    await new Promise((done) => setTimeout(done, 1000))
  }
}

/** Why the wrapper must not run this, or null. The guard saw only the wrapper's text, which a rule anchored with ^ does
 * not match, so its test is put to the command as it would be written without the wrapper. Unlike the queue, this
 * fails closed. */
async function guarded(args) {
  // Quoted only where a shell would need it: the guard ignores some words inside quotes, as it would in the hook.
  const command = args.map((a) => (/^$|[\s&|;<>()#'$`*?{}]/.test(a) ? `"${a}"` : a)).join(' ')
  const alone = 'Run it without the wrapper, on its own (no cd, VAR=x or other command on the same line), so the guard can ask the user.'
  try {
    const { needsUser, readRules } = await import('./guard.mjs')
    const why = needsUser('Bash', { command }, readRules(process.env.JARVIS_RULES))
    return why ? `Test queue: not run, because Jarvis always asks the user before ${why}. ${alone}` : null
  } catch {
    return `Test queue: not run, because it could not check this command against the always-ask rules. ${alone}`
  }
}

async function run(args) {
  const no = !heavyWords(args) || args.some((a) => UNSAFE.test(a))
    ? 'Test queue: this wrapper only runs a heavy check, test or build command, with no " % ! ^ or newline in its arguments. Run anything else without it.'
    : await guarded(args)
  if (no) {
    process.stderr.write(no + '\n')
    process.exitCode = 2
    return
  }
  let slot = null
  try {
    if (process.env.JARVIS_SLOT_HELD !== '1' && cap() >= 1) slot = await takeSlot(cap())
  } catch {
    // A slot that cannot be had never stops the run.
  }
  // A shell is needed for .cmd files. The program name is one of the known ones; every argument is quoted.
  const line = [args[0], ...args.slice(1).map((a) => `"${a.replace(/\\+$/, '$&$&')}"`)].join(' ')
  const child = spawn(line, { stdio: 'inherit', shell: true, env: { ...process.env, JARVIS_SLOT_HELD: '1' } })
  // The slot is freed when this process ends, so the run must end with it, not only the cmd.exe in between. A hard
  // kill (TerminateProcess, taskkill /F without /T) runs no code here and cannot be caught.
  process.on('exit', () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => process.exit(1))
  const finish = (code) => {
    process.exitCode = code
    slot?.close()
  }
  child.on('error', () => finish(1))
  child.on('exit', (code) => finish(code ?? 1))
}

/** A file's full path in one spelling (junctions followed, any case on Windows). */
const fullPath = (p) => {
  const real = realpathSync(resolve(p))
  return process.platform === 'win32' ? real.toLowerCase() : real
}
const isMain = !!process.argv[1] && (() => {
  try {
    return fullPath(process.argv[1]) === fullPath(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()
if (isMain) {
  if (process.argv[2] === '--hook') hook()
  else void run(process.argv.slice(2))
}
