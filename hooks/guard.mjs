// The always-ask list, enforced in every session Jarvis starts (a PreToolUse hook; docs/build-plan.md).
// A matching action is refused until the user approves that one action: Jarvis writes its key to the approvals
// file (JARVIS_APPROVALS), and this hook removes the key when it lets the action through, so each yes is used once.
// The user's own extra rules (a live database, a shop's API) come from their profile (JARVIS_RULES).
// Read-only folders (a vault the user lets Jarvis read but never change) are refused outright, with no approval:
// file tools may read there, but nothing may write, and a shell command that names one (or runs inside one)
// may not use a command that changes files. Project folders inside one are left out of it (`except`).
// Plain JavaScript with no imports beyond Node, so it runs as `node guard.mjs` in any session.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { devNull, homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'

// ---- The push rule ---------------------------------------------------------------------------------------------
// A: the old pattern on the command with quoted text blanked, but a `push` inside a path or file name
// (`lib/push-sender.ts`, `push/notes.md`, `a.push`, `no-push`) does not count.
const PUSH_WORD = /\bgit\b(?!\s+stash\b)[^\n;&|]*(?<![\w/\\.-])\bpush\b(?![\w/\\.-])/i
// B: the command read as shell words, so quoting, escapes, variables, aliases, wrappers and other spellings of git
// are seen for what they are. Anything it cannot read with confidence asks.
const GIT_PUSHES = new Set(['push', 'send-pack', 'http-push'])
const GIT_OPTION_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'])
const PUSH_SUBCOMMAND = /^(push|send-pack|http-push)([-.]|$)/i
const NOT_A_PLAIN_NAME = /[$`{}%^*?[\]()]/
const REDIRECT_OP = /^(&>>?|<<<|<<-?|<>|>>|>\||>&|<&|>|<)/
// Git config can come from the environment or --config-env, which makes any word an alias for push.
const GIT_CONFIG_SMUGGLE = /GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)|\bGIT_CONFIG(?![\w.-])|--config-env|alias\./i
const ASSIGNMENT = /^[A-Za-z_]\w*=/
const MAX_DEPTH = 4

/** The commands in a shell text, each as its words, and the texts of `$(...)` and backtick substitutions.
 * Commands end at an unquoted newline ; & | ( ) < >; words at unquoted whitespace. Nothing is dropped.
 * With `redirects`, redirections are read as redirections and taken out of the words (see wordsPush, which reads the
 * text both ways, so this only ever adds what is looked at). */
function shellWords(text, redirects = false) {
  const commands = []
  const subs = []
  let words = []
  let word = null
  let skipNext = false
  // Plain reading only: a `>` ended the command, so the word after it is a file the shell writes, never a command.
  // It is left out of the next command unless it holds whitespace or an operator (text a rule still reads as a command).
  let afterOut = false
  const add = (s) => {
    word = (word ?? '') + s
  }
  const endWord = () => {
    if (word !== null && !skipNext && !(afterOut && !/[\s;&|\n]/.test(word))) words.push(word)
    if (word !== null) skipNext = afterOut = false
    word = null
  }
  const endCommand = () => {
    endWord()
    skipNext = afterOut = false
    if (words.length) commands.push(words)
    words = []
  }
  /** Index just past the `)` that closes the `(` at i, or the end of the text. */
  const closeParen = (i) => {
    // The `(` at i is the one being closed, so the count starts at 1: with 0 the first `)` was never seen as the end,
    // and every `$(` swallowed the rest of the text (nesting too deep, so a text with a few `$(` asked as a push).
    let depth = 1
    for (let j = i + 1; j < text.length; j++) {
      const d = text[j]
      if (d === '\\') j++
      else if (d === "'" || d === '"') {
        for (j++; j < text.length && text[j] !== d; j++) if (d === '"' && text[j] === '\\') j++
      } else if (d === '(') depth++
      else if (d === ')' && --depth === 0) return j + 1
    }
    return text.length
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "'") {
      const j = text.indexOf("'", i + 1)
      const end = j < 0 ? text.length : j
      add(text.slice(i + 1, end))
      i = end
    } else if (c === '"') {
      let inside = ''
      for (i++; i < text.length && text[i] !== '"'; i++) {
        const n = text[i + 1]
        if (text[i] === '$' && n === '(') {
          // A substitution inside double quotes runs too: collected like an unquoted one.
          const end = closeParen(i + 1)
          inside += text.slice(i, end)
          subs.push(text.slice(i + 2, text[end - 1] === ')' ? end - 1 : end))
          i = end - 1
        } else if (text[i] !== '\\') inside += text[i]
        else if (n === '"' || n === '\\' || n === '$' || n === '`') inside += text[++i]
        else if (n === '\n') i++
        else inside += '\\'
      }
      add(inside)
    } else if (c === '\\') {
      const n = text[i + 1]
      if (n === '\n') i++
      else if (n === '\r' && text[i + 2] === '\n') i += 2
      else if (n !== undefined) add(text[++i])
    } else if (c === '$' && text[i + 1] === '(') {
      const end = closeParen(i + 1)
      add(text.slice(i, end))
      subs.push(text.slice(i + 2, text[end - 1] === ')' ? end - 1 : end))
      i = end - 1
    } else if (c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== '`') j += text[j] === '\\' ? 2 : 1
      const end = Math.min(j, text.length - 1)
      add(text.slice(i, end + 1))
      subs.push(text.slice(i + 1, j))
      i = end
    } else if (redirects && (c === '<' || c === '>') && text[i + 1] === '(') {
      // Process substitution: an expansion, like $(...).
      const end = closeParen(i + 1)
      add(text.slice(i, end))
      subs.push(text.slice(i + 2, text[end - 1] === ')' ? end - 1 : end))
      i = end - 1
    } else if (redirects && (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>'))) {
      // A redirection: [n]>file, >>, >&m, &>file, <file, <<word, <<<word. The operator, its fd number and its target
      // word leave the command's words, so the command stays in one piece.
      if (word !== null && /^\d+$/.test(word) && /\d/.test(text[i - 1])) word = null
      else endWord()
      i += REDIRECT_OP.exec(text.slice(i, i + 3))[0].length - 1
      skipNext = true
    } else if (redirects && c === '(' && (words.length || word !== null)) {
      // A `(` after a command has started (PowerShell `git (echo push)`): the command so far, ending in `(`.
      endWord()
      commands.push([...words, '('])
      words = []
    } else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if ('\n;&|()<>'.includes(c)) {
      endCommand()
      if (c === '>' && !redirects) afterOut = true
    } else add(c)
  }
  endCommand()
  return { commands, subs }
}

const baseName = (w) => w.slice(Math.max(w.lastIndexOf('/'), w.lastIndexOf('\\')) + 1).toLowerCase().replace(/\.exe$/, '')

/** `gh repo sync`, and `gh api` with a method other than GET/HEAD or with fields (which make it a POST). */
function ghChanges(args) {
  const plain = args.filter((a) => !a.startsWith('-'))
  if (plain[0] === 'repo' && plain[1]?.toLowerCase() === 'sync') return true
  if (plain[0] !== 'api') return false
  const methods = []
  for (let n = 0; n < args.length; n++) {
    const a = args[n]
    if (a === '-X' || a === '--method') methods.push(args[++n] ?? '?')
    else if (/^-X./.test(a)) methods.push(a.slice(2))
    else if (/^--method=/i.test(a)) methods.push(a.slice(9))
  }
  if (methods.some((m) => !/^(GET|HEAD)$/i.test(m))) return true
  const fields = args.some((a) => /^-[fF]/.test(a) || /^--(field|raw-field|input)(=|$)/.test(a))
  return fields && !methods.some((m) => /^GET$/i.test(m))
}

/** True when the shell text may push to a git remote (kind 'push'), or may merge a branch (kind 'merge'). */
function wordsPush(text, depth, kind = 'push', hit = null) {
  if (depth > MAX_DEPTH) {
    if (hit && !hit.text) hit.text = text
    return true
  }
  // Read twice: the plain way (a redirection ends a command), and with redirections taken out of the words. Both
  // are looked at, so the second reading can only make the guard ask more.
  const plain = shellWords(text)
  const read = shellWords(text, true)
  const subs = new Set([...plain.subs, ...read.subs])
  const seen = new Set()
  const commands = [...plain.commands, ...read.commands].filter((w) => !seen.has(JSON.stringify(w)) && seen.add(JSON.stringify(w)))
  for (const sub of subs) if (wordsPush(sub, depth + 1, kind, hit)) return true
  for (const w of commands) {
    const lower = w.map((x) => x.toLowerCase())
    const first = w.findIndex((x) => !ASSIGNMENT.test(x))
    // The command's words are the text a refusal names.
    const yes = () => {
      if (hit && !hit.text) hit.text = w.join(' ')
      return true
    }
    let hasGit = false
    for (let i = 0; i < w.length; i++) {
      if (baseName(w[i]) !== 'git') continue
      hasGit = true
      let j = i + 1
      while (j < w.length && w[j].startsWith('-')) j += GIT_OPTION_WITH_VALUE.has(w[j]) ? 2 : 1
      // A read-only subcommand (log, show, diff...) after known global options only reads: `push` after it is an argument.
      const at = gitSubAt(w, i)
      const readOnly = at >= 0 && READ_ONLY_GIT.has(lower[at]) && !w.slice(at + 1).some(runsProgram)
      if (kind === 'merge') {
        // The subcommand itself (`git merge.exe` runs git-merge.exe), exactly `merge`: merge-base, mergetool,
        // merge-file and the rest are other commands. `merge --abort` and `--quit` only undo a merge.
        const sub = j < w.length ? lower[j].replace(/\.exe$/, '') : ''
        if (sub === 'merge') {
          const rest = lower.slice(j + 1)
          if (!(rest.some((x) => x === '--abort' || x === '--quit') && rest.every((x) => x.startsWith('-')))) return yes()
        }
        if (sub === 'subtree' && lower.slice(j + 1).some((x) => x === 'merge' || x === 'pull')) return yes()
      } else if (!readOnly && w[i + 1] !== 'stash' && lower.slice(i + 1).some((x) => GIT_PUSHES.has(x.replace(/\.exe$/, '')))) {
        // Git for Windows runs `git push.exe` as git-push.exe, so a trailing .exe does not hide the word.
        return yes()
      }
      // The subcommand can also be an alias or an expansion, or a git-push-* script (`git push-all`).
      if (j < w.length ? NOT_A_PLAIN_NAME.test(w[j]) || (kind === 'push' && PUSH_SUBCOMMAND.test(w[j])) : lower.slice(0, i).includes('xargs')) return yes()
    }
    if (kind === 'merge') {
      if (first >= 0 && /[$`]/.test(w[first]) && lower.slice(first + 1).includes('merge')) return yes()
      if (w.some((x) => /\bgit-merge(\.exe)?(?![-\w.])/i.test(x))) return yes()
    } else {
      if (hasGit && lower.some((x) => x.startsWith('alias.'))) return yes()
      if (first >= 0 && /[$`]/.test(w[first]) && lower.slice(first + 1).includes('push')) return yes()
      if (w.some((x) => /\bgit-(push|send-pack|http-push)\b/i.test(x))) return yes()
      if (first >= 0 && baseName(w[first]) === 'gh' && ghChanges(w.slice(first + 1))) return yes()
    }
    for (let n = 0; n < w.length; n++) {
      const x = w[n]
      if (x !== text && /[\s;&|\n]/.test(x) && wordsPush(x, depth + 1, kind, hit)) return true
      if (ASSIGNMENT.test(x) && wordsPush(x.slice(x.indexOf('=') + 1), depth + 1, kind, hit)) return true
      if (hasGit) {
        // `-c key=value` with a key that is not harmless (core.pager, core.sshCommand...): the value can be a command.
        const cfg = lower[n - 1] === '-c' ? x : /^-c./.test(x) ? x.slice(2) : ''
        const eq = cfg.indexOf('=')
        if (eq > 0 && !HARMLESS_CONFIG.test(cfg) && wordsPush(cfg.slice(eq + 1).replace(/^!/, ''), depth + 1, kind, hit)) return true
        // A program given attached to a running option (`-Ogit\ push`, `--open=...`): its value is a command.
        const attached = /^-[A-Za-z0-9]*O(.+)$/.exec(x)?.[1] ?? (x.startsWith('--') && x.indexOf('=') > 0 && runsProgram(x) ? x.slice(x.indexOf('=') + 1) : '')
        if (attached && wordsPush(attached, depth + 1, kind, hit)) return true
      }
    }
  }
  return false
}

/** True when the shell text may merge a branch (see wordsPush). A throw is not caught here: the hook fails closed. */
const wordsMerge = (text, hit = null) => wordsPush(text, 0, 'merge', hit)

// ---- Web requests to a site other than this computer ------------------------------------------------------------
const WEB_REASON = 'a web request to a site other than this computer'
const FETCHERS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer', 'bitsadmin', 'certutil', 'nc', 'ncat', 'netcat', 'telnet'])
const SCRIPT_RUNNERS = new Set(['python', 'python2', 'python3', 'py', 'node', 'nodejs', 'deno', 'bun', 'ruby', 'perl', 'php'])
const SHELL_RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh'])
/** Words that may stand before the command they run (`sudo curl`, `timeout 5 curl`, `$r = iwr`). */
const BEFORE_COMMAND = new Set(['sudo', 'xargs', 'env', 'time', 'command', 'exec', 'nohup', 'nice', 'timeout', 'start', 'call', 'then', 'do', 'else', 'if', '!', '=', 'builtin'])
/** Options that take the next word as a value, not a URL. Unknown options are not listed: their next word is looked at. */
const WEB_VALUE_OPTIONS = new Set(
  ('--output --header --data --data-raw --data-binary --data-urlencode --request --user-agent --user --referer --cookie --cookie-jar ' +
    '--max-time --write-out --upload-file --form --form-string --range --cert --key --cacert --retry --connect-timeout --limit-rate ' +
    '--output-document --post-data --post-file --timeout --tries --directory-prefix --header --http-user --http-password ' +
    '-outfile -method -headers -body -contenttype -useragent -timeoutsec -infile -credential -websession -maximumredirection -sessionvariable')
    .split(' ')
)
// Short value options differ by tool, so only these (curl and wget letters) are read as taking a value.
const SHORT_VALUE_OPTIONS = new Set(['-o', '-H', '-d', '-A', '-u', '-b', '-c', '-m', '-w', '-T', '-F', '-r', '-y', '-z', '-O', '-U', '-P', '-t', '-X', '-E', '-D', '-a'])
const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s'"`<>)]+/gi
// curl and wget read a short option differently, so each has its own tables. A short option in neither table asks.
const CURL_SHORT_VALUE = new Set('oHdAubcmwTFXEDeyYzCrtPUQ'.split(''))
const CURL_SHORT_FLAG = new Set('sSLfkvIiOgGNnJRZ46aBlpMVj0123#'.split(''))
const WGET_SHORT_VALUE = new Set('OoaTtwPUQlARDIXBe'.split(''))
const WGET_SHORT_FLAG = new Set('qcNrHvdkpxEmLbSFVh46'.split(''))
const WGET_EXACT_FLAG = new Set(['-nv', '-np', '-nd', '-nH', '-nc', '-nh'])
const LOCAL_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#][^\\@]*)?$/i
const FETCHER_WORD = new RegExp(`(?<![\\w-])(${[...FETCHERS].join('|')})(?![\\w-])`, 'gi')
const ENCODED_FLAG = new RegExp(`\\b(?:powershell|pwsh)(?:\\.exe)?\\b[^;&|\\n]*\\s[-/](?:${[...Array(14).keys()].map((n) => 'encodedcommand'.slice(0, n + 1)).concat('ec').join('|')})(?![\\w-])`, 'i')
// A setting that moves a fetcher off the plain request: a proxy, a config or trust location, a key log.
const FETCH_SETTING = /(?<![\w-])(?:\w*_proxy|curl_home|wgetrc|sslkeylogfile|curl_ca_bundle)\s*=|(?<![\w-])[._]?(?:curlrc|wgetrc)(?![\w-])/i

/** Whether a URL or host operand is exactly this computer. Anything unreadable, or with userinfo, is not. */
function localOperand(s) {
  if (/[$`%\\@{]/.test(s)) return false
  return LOCAL_URL.test(s)
}

/** The words after a fetcher: its operands, with option values and port numbers left out. null: a proxy or redirect
 * option, or anything that hides where it goes, so the caller asks. */
function webOperands(name, args) {
  const found = []
  for (let n = 0; n < args.length; n++) {
    const a = args[n]
    const low = a.toLowerCase()
    if (/^--(proxy|preproxy|connect-to|resolve|config|socks|input-file|execute)/i.test(a) || /^-(proxy|proxycredential|proxyusedefaultcredentials)$/i.test(a)) return null
    if (/^-[A-Za-z]*[xK]/.test(a) && name !== 'nc' && name !== 'ncat' && name !== 'netcat' && name !== 'telnet' && !/^-[A-Z][a-z]/.test(a)) return null
    if (name === 'wget' && /^-[A-Za-z]*[ei]/.test(a)) return null
    if ((name === 'curl' || name === 'wget') && /^-[^-]/.test(a)) {
      // Short options: each letter is a no-value flag or a value flag (the rest of the word, or the next word, is its
      // value). A letter in neither table is unknown, so the caller asks.
      const flags = name === 'curl' ? CURL_SHORT_FLAG : WGET_SHORT_FLAG
      const values = name === 'curl' ? CURL_SHORT_VALUE : WGET_SHORT_VALUE
      if (name === 'wget' && WGET_EXACT_FLAG.has(a)) continue
      for (let k = 1; k < a.length; k++) {
        if (flags.has(a[k])) continue
        if (!values.has(a[k])) return null
        if (k === a.length - 1) {
          if (n + 1 >= args.length) return null
          n++
        }
        break
      }
    } else if (a === '--url' || low === '-uri') {
      if (n + 1 >= args.length) return null
      found.push(args[++n])
    } else if (/^--url=/.test(a)) found.push(a.slice(6))
    else if (/^-uri[:=]/i.test(a)) found.push(a.slice(5))
    else if (a.startsWith('-') && a.length > 1) {
      const takes = a.startsWith('--') || a.length > 2 ? WEB_VALUE_OPTIONS.has(low) : SHORT_VALUE_OPTIONS.has(a)
      if (takes && !a.includes('=')) n++
    } else if (!/^\d+$/.test(a)) found.push(a)
  }
  return found
}

/** The text of the first web request to a site other than this computer in a shell text, or null. Reads the shell text
 * both ways like wordsPush; `sh -c`, `cmd /c`, `powershell -Command` and `eval` text is read the same way. */
function webOutside(text, envText = text) {
  const cleared = new Map()
  const hit = webExact(text, 0, cleared)
  if (hit) return hit
  // Backstop for a command the exact reading cannot see (behind an unknown wrapper, in a variable, in text a shell runs).
  const count = (name) => cleared.get(name) ?? 0
  // A fetcher name counts when both views show it: the env view empties a grep pattern, which is only text to search for.
  const inEnv = new Map()
  // Both are read with quotes and backslashes taken out too, so `cu''rl` is `curl`.
  const bare = text.replace(/["'\\]/g, '')
  for (const m of envText.replace(/["'\\]/g, '').matchAll(FETCHER_WORD)) inEnv.set(m[1].toLowerCase(), (inEnv.get(m[1].toLowerCase()) ?? 0) + 1)
  const seenWords = new Map()
  // A lone echo or printf with no pipe, redirect, expansion or second command only prints its words.
  const justPrints = /^\s*(?:echo|printf)(?:\s+[^|<>;&`$()\n\\]*)?$/i.test(text)
  for (const m of justPrints ? [] : bare.matchAll(FETCHER_WORD)) {
    const name = m[1].toLowerCase()
    if (name === 'certutil' && !/[-/]urlcache/i.test(text)) continue
    seenWords.set(name, (seenWords.get(name) ?? 0) + 1)
    if (seenWords.get(name) > count(name) && seenWords.get(name) <= (inEnv.get(name) ?? 0)) return clip(bare, m)
  }
  if (seenWords.size && FETCH_SETTING.test(text)) return clip(text, FETCH_SETTING.exec(text))
  const enc = ENCODED_FLAG.exec(text) ?? ENCODED_FLAG.exec(bare)
  if (enc) return clip(ENCODED_FLAG.test(text) ? text : bare, enc)
  // A URL in a git command at command head (no wrapper before it) is left alone: git's network routes are not covered here.
  const gitUrls = new Map()
  for (const w of shellWords(text).commands)
    if (baseName(w[0]) === 'git') for (const x of w) for (const u of x.match(URL_IN_TEXT) ?? []) gitUrls.set(u, (gitUrls.get(u) ?? 0) + 1)
  for (const m of text.matchAll(URL_IN_TEXT)) {
    if (localOperand(m[0])) continue
    if (gitUrls.get(m[0])) gitUrls.set(m[0], gitUrls.get(m[0]) - 1)
    else return clip(text, m)
  }
  return null
}

/** The text of a command whose command word, after wrappers, is a bare variable (`$X`, `${X}`), found in the text, in
 * `$(...)` text and in `sh -c` text; null when there is none. The variable's value is not known, so it can be a fetcher. */
function bareVariableCommand(text, depth = 0) {
  if (depth > MAX_DEPTH) return text || '(nested too deep)'
  const plain = shellWords(text)
  const read = shellWords(text, true)
  for (const sub of new Set([...plain.subs, ...read.subs])) {
    const r = bareVariableCommand(sub, depth + 1)
    if (r) return r
  }
  for (const w of [...plain.commands, ...read.commands]) {
    const first = w.findIndex((x, i) => !ASSIGNMENT.test(x) && !BEFORE_COMMAND.has(x.toLowerCase()) && !/^-/.test(x) && !/^\d+$/.test(x) && !(i > 0 && /^\d+$/.test(w[i - 1])))
    if (first >= 0 && /^\$(?:\w+|\{\w+\})$/.test(w[first]) && !/^[-+*/]?=$/.test(w[first + 1] ?? '')) return w.join(' ')
    const name = first >= 0 ? baseName(w[first]) : ''
    if (SHELL_RUNNERS.has(name) || name === 'eval') {
      const args = w.slice(first + 1)
      const at = args.findIndex((x) => /^[-/](c|k|command)$/i.test(x))
      for (const t of new Set([...args.filter((x) => /\s|^\$/.test(x)), ...(at >= 0 || name === 'eval' ? [args.slice(at + 1).join(' ')] : [])])) {
        const r = bareVariableCommand(t, depth + 1)
        if (r) return r
      }
    }
  }
  return null
}

function webExact(text, depth, cleared) {
  if (depth > MAX_DEPTH) return text || '(nested too deep)'
  if (/\/dev\/(tcp|udp)\//i.test(text)) return clip(text, /\/dev\/(tcp|udp)\/[^\s;&|]*/i.exec(text))
  const plain = shellWords(text)
  const read = shellWords(text, true)
  for (const sub of new Set([...plain.subs, ...read.subs])) {
    const w = webExact(sub, depth + 1, cleared)
    if (w) return w
  }
  // Fetchers found at command head with local operands, per reading; the larger count stands (one command is in both).
  const clearedHere = [new Map(), new Map()]
  const seen = new Set()
  const views = [...plain.commands.map((c) => [c, 0]), ...read.commands.map((c) => [c, 1])]
  for (const [w, view] of views) {
    if (seen.has(JSON.stringify(w))) continue
    seen.add(JSON.stringify(w))
    const yes = w.join(' ')
    const head = w.findIndex((x, i) => !ASSIGNMENT.test(x) && !BEFORE_COMMAND.has(x.toLowerCase()) && !/^-/.test(x) && !/^\d+$/.test(x) && !x.startsWith('$') && !(i > 0 && /^\d+$/.test(w[i - 1])))
    const proxied = w.some((x, i) => (head < 0 || i < head) && /^(https?|all|ftp)_proxy=/i.test(x))
    // A command word built from a variable or substitution (`${X}rl`) hides what runs, unless it is an assignment target.
    const first = w.findIndex((x, i) => !ASSIGNMENT.test(x) && !BEFORE_COMMAND.has(x.toLowerCase()) && !/^-/.test(x) && !/^\d+$/.test(x) && !(i > 0 && /^\d+$/.test(w[i - 1])))
    // A bare `$name` is left to the push and merge reading (it asks there); anything built around a `$` asks here.
    if (first >= 0 && /\$/.test(w[first]) && !/^\$\w+$/.test(w[first]) && !/^[-+*/]?=$/.test(w[first + 1] ?? '')) return yes
    if (head < 0) continue
    const name = baseName(w[head])
    const args = w.slice(head + 1)
    if (SHELL_RUNNERS.has(name) || name === 'eval') {
      const at = args.findIndex((x) => /^[-/](c|k|command)$/i.test(x))
      const texts = [...args.filter((x) => /\s/.test(x)), ...(at >= 0 || name === 'eval' ? [args.slice(at + 1).join(' ')] : [])]
      // The texts are readings of one command, so together they clear it once: the larger count stands.
      const best = new Map()
      for (const t of new Set(texts)) {
        const own = new Map()
        const r = webExact(t, depth + 1, own)
        if (r) return r
        for (const [k, v] of own) best.set(k, Math.max(best.get(k) ?? 0, v))
      }
      for (const [k, v] of best) clearedHere[view].set(k, (clearedHere[view].get(k) ?? 0) + v)
    }
    if (SCRIPT_RUNNERS.has(name) || SHELL_RUNNERS.has(name)) {
      for (const a of args) for (const url of a.match(URL_IN_TEXT) ?? []) if (!localOperand(url)) return yes
    }
    const client = w.some((x) => /\bWebClient\b/i.test(x))
    const isFetcher = FETCHERS.has(name) && (name !== 'certutil' || args.some((x) => /^[-/]urlcache/i.test(x)))
    if (!isFetcher && !client) continue
    if (proxied) return yes
    const urls = client ? w.flatMap((x) => x.match(URL_IN_TEXT) ?? []) : webOperands(name, args)
    if (!urls || !urls.length || !urls.every(localOperand)) return yes
    if (isFetcher) clearedHere[view].set(name, (clearedHere[view].get(name) ?? 0) + 1)
  }
  for (const name of new Set([...clearedHere[0].keys(), ...clearedHere[1].keys()]))
    cleared.set(name, (cleared.get(name) ?? 0) + Math.max(clearedHere[0].get(name) ?? 0, clearedHere[1].get(name) ?? 0))
  return null
}

// A subcommand that only reads. After the known global options (and nothing else), `push` beside it is an argument.
const READ_ONLY_GIT = new Set(['log', 'show', 'diff', 'grep', 'status', 'ls-files', 'blame', 'rev-parse'])
// `-c key=value` for settings that only change how output looks; any other (core.pager, alias.*, ...) can run a program.
const HARMLESS_CONFIG = /^(core\.quotepath|color\.ui|core\.autocrlf|core\.safecrlf|core\.precomposeunicode|log\.date|log\.decorate)=[\w.-]*$/i
const GIT_FLAGS = new Set(['--no-pager', '-P', '--paginate', '-p', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks'])
/** The index of git's subcommand in the words (git is w[i]), read past known global options only; -1 when an unknown
 * option, or nothing, is there. */
function gitSubAt(w, i) {
  let j = i + 1
  while (j < w.length) {
    if (w[j] === '-C') j += 2
    else if (w[j] === '-c' && HARMLESS_CONFIG.test(w[j + 1] ?? '')) j += 2
    else if (GIT_FLAGS.has(w[j]) || /^--(git-dir|work-tree)=/.test(w[j])) j++
    else break
  }
  return j < w.length && !w[j].startsWith('-') ? j : -1
}
const GIT_GLOBALS_RE = '(?:\\s+(?:-C\\s+[^\\s;&|$`(){}<>]+|-c\\s+(?:core\\.quotepath|color\\.ui|core\\.autocrlf|core\\.safecrlf|core\\.precomposeunicode|log\\.date|log\\.decorate)=[\\w.-]*|--git-dir=[^\\s;&|$`(){}<>]+|--work-tree=[^\\s;&|$`(){}<>]+|--no-pager|-P|--paginate|-p|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks))*'
// The same for the text with quotes blanked: a read-only git command up to the next operator, as just `git log`.
const READ_ONLY_GIT_SPAN = new RegExp('\\bgit' + GIT_GLOBALS_RE + '\\s+(?:log|show|diff|grep|status|ls-files|blame|rev-parse)(?![\\w.-])[^\\n;&|$`(){}<>]*', 'g')
// Options that run a program (a pager, a diff driver) or write a file: a git command with one is not read-only.
const RUNNING_LONG = ['--open-files-in-pager', '--output', '--ext-diff', '--textconv', '--exec', '--upload-pack', '--receive-pack', '--pre', '--hostname-bin', '--compress-program']
const RUNNING_SINGLE = new Set(['-exec', '-execdir', '-ok', '-okdir'])
/** Whether one command word is an option that runs a program or writes a file. A long option may be a unique prefix
 * (git takes `--open` for `--open-files-in-pager`), so any of 3 or more characters that starts one counts. */
function runsProgram(word) {
  if (RUNNING_SINGLE.has(word) || /^-[A-Za-z0-9]*O/.test(word)) return true
  if (!word.startsWith('--')) return false
  const eq = word.indexOf('=')
  const name = eq < 0 ? word : word.slice(0, eq)
  return name.length >= 3 && RUNNING_LONG.some((o) => o.startsWith(name))
}
const stripReadOnlyGit = (bare) => bare.replace(READ_ONLY_GIT_SPAN, (m) => (m.split(/\s+/).some(runsProgram) ? m : 'git log'))

// ---- Moving main without a merge ---------------------------------------------------------------------------------
const MODE_FLAGS = new Set(['--soft', '--mixed', '--hard', '--keep', '--merge'])
/** A ref name that is main or master (`main`, `+main`, `refs/heads/master`). */
const isMainRef = (r) => /^(main|master)$/i.test(String(r).replace(/^\+/, '').replace(/^refs\/heads\//i, ''))
const isMainBranch = (b) => /^(main|master)$/i.test(String(b ?? ''))

/** The forced-create flag in an argument: its attached branch name ('' when none), or undefined when it is not there.
 * `letter` is matched in a bundle of short flags (`-fB`, `-Bmain`), case-sensitive; `long` is the long form. */
function forcedCreateIn(a, letter, long) {
  if (a.startsWith('--')) {
    // git accepts a unique prefix of a long option: anything longer than `--force` that starts `--force-create`.
    const eq = a.indexOf('=')
    const name = eq < 0 ? a : a.slice(0, eq)
    if (long && name.length > 7 && `--${long}`.startsWith(name)) return eq < 0 ? '' : a.slice(eq + 1)
    return undefined
  }
  if (!a.startsWith('-')) return undefined
  const i = a.indexOf(letter, 1)
  return i > 0 && /^-[A-Za-z]*$/.test(a.slice(0, i)) ? a.slice(i + 1) : undefined
}
const forcedCreate = (args, letter, long) => args.some((a) => forcedCreateIn(a, letter, long) !== undefined)
/** With a forced create present: asks when the attached name (or, with none, any plain word) is main or master. */
function forcedCreateMain(args, letter, long, plain) {
  // git uses the last forced-create flag, so every one of them is checked.
  for (const a of args) {
    const name = forcedCreateIn(a, letter, long)
    if (name === undefined) continue
    if (name ? isMainRef(name) : plain.some(isMainRef)) return true
  }
  return false
}

/** `--force`, `--move` or `--copy` in any shortened form (`--forc`, `--m=x`). */
function branchLong(a) {
  const m = /^--([^=]+)(?:=.*)?$/s.exec(a)
  return !!m && ['force', 'move', 'copy'].some((f) => f.startsWith(m[1]))
}

/** True when one git subcommand with its arguments moves main or master (or the checked-out main) outside a merge. */
function gitMovesMain(sub, args, branch, onDefault = false) {
  const plain = args.filter((a) => !a.startsWith('-'))
  const onMain = typeof branch === 'string' && isMainBranch(branch)
  if (sub === 'pull') return true
  // A symbolic ref can point at main under any name, so every update-ref asks.
  if (sub === 'update-ref') return true
  // Main as the target, or main itself made a pointer (or deleted), both move it.
  if (sub === 'symbolic-ref') return plain.some(isMainRef)
  if (sub === 'branch') return args.some((a) => branchLong(a) ||(/^-[A-Za-z]*[fmc]/i.test(a) && !a.startsWith('--'))) && plain.some(isMainRef)
  if (sub === 'checkout') return forcedCreate(args, 'B', null) && forcedCreateMain(args, 'B', null, plain)
  if (sub === 'switch') return forcedCreate(args, 'C', 'force-create') && forcedCreateMain(args, 'C', 'force-create', plain)
  if (sub === 'fetch') return plain.some((a) => a.includes(':') && isMainRef(a.slice(a.indexOf(':') + 1)))
  if (sub === 'rebase') return onMain || onDefault || (plain.length >= 2 && isMainRef(plain[plain.length - 1]))
  if (sub === 'cherry-pick') return onMain
  if (sub === 'reset') {
    if (!onMain && !onDefault) return false
    if (args.some((a) => MODE_FLAGS.has(a))) return true
    // Without a mode flag, a reset to HEAD or of paths only does not move the branch.
    return !(args.includes('--') || plain.length === 0 || plain[0].toLowerCase() === 'head')
  }
  return false
}

/** True when the shell text may move main or master other than by a merge (see gitMovesMain). `branch` is the branch
 * checked out (a string), or undefined when it was not read, which leaves out the rules that depend on it. */
function wordsMain(text, depth, branch, hit = null, onDefault = false) {
  if (depth > MAX_DEPTH) {
    if (hit && !hit.text) hit.text = text
    return true
  }
  const plain = shellWords(text)
  const read = shellWords(text, true)
  const subs = new Set([...plain.subs, ...read.subs])
  const seen = new Set()
  const commands = [...plain.commands, ...read.commands].filter((w) => !seen.has(JSON.stringify(w)) && seen.add(JSON.stringify(w)))
  for (const sub of subs) if (wordsMain(sub, depth + 1, branch, hit, onDefault)) return true
  for (const w of commands) {
    const yes = () => {
      if (hit && !hit.text) hit.text = w.join(' ')
      return true
    }
    for (let i = 0; i < w.length; i++) {
      if (baseName(w[i]) !== 'git') continue
      let j = i + 1
      while (j < w.length && w[j].startsWith('-')) j += GIT_OPTION_WITH_VALUE.has(w[j]) ? 2 : 1
      if (j >= w.length) continue
      if (NOT_A_PLAIN_NAME.test(w[j])) return yes()
      if (gitMovesMain(w[j].toLowerCase().replace(/\.exe$/, ''), w.slice(j + 1), branch, onDefault)) return yes()
    }
    // A wrapper's quoted command (`sh -c "git pull"`); a git command's own words (a commit message) are not commands.
    if (baseName(w[0]) !== 'git')
      for (const x of w) if (x !== text && /[\s;&|\n]/.test(x) && wordsMain(x, depth + 1, branch, hit, onDefault)) return true
  }
  return false
}

// ---- Text that is data, not commands ---------------------------------------------------------------------------------
// The shell text a rule reads can have parts taken out first, where they are only data. It is done on the Bash tool's
// text only, and only when the whole command can be read with confidence (scanShell); anything else is scanned as is.
//  - the search pattern of grep, egrep, fgrep, rg and `git grep` (for the .env rule);
//  - quoted words of echo, printf, grep and `git log|grep`, when their output is not piped on and not written to any
//    file (for the shell reading). A heredoc body, or text written to a file, is never data: the file can be run later.
const DATA_COMMANDS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg'])
const GREP_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg'])
const COMPOUND_WORDS = new Set(['do', 'done', 'then', 'else', 'elif', 'fi', 'esac', 'while', 'until', 'for', 'if', 'case', 'select', 'function', '{', '}', '!', 'time', 'coproc'])
const SHORT_FLAGS = /^-[acEFGHhIiLlnoPqRrsTUuVvwWxzZb]+$/
const SHORT_FLAGS_E = /^-[acEFGHhIiLlnoPqRrsTUuVvwWxzZb]*e$/
const LONG_FLAGS = new Set(['--recursive', '--ignore-case', '--line-number', '--extended-regexp', '--fixed-strings', '--perl-regexp', '--count', '--files-with-matches', '--files-without-match', '--no-messages', '--word-regexp', '--null', '--no-index', '--untracked', '--invert-match', '--only-matching', '--quiet', '--color', '--no-color', '--hidden', '--no-ignore', '--text', '--with-filename', '--no-filename', '--smart-case', '--heading', '--no-heading', '--full-name'])
const NOT_PLAIN_OPTION = /^--(file|pre|pre-glob|exclude-from|ignore-file|hostname-bin|regexp|open-files-in-pager|exec)(?![\w-])/
const REBINDERS = new Set(['hash', 'enable', 'alias', 'builtin', 'command', 'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'set', 'source', '.', 'eval', 'function'])
const REDIRECT_ONLY = /^[0-9&]*[<>]+&?[0-9]*$/

/** The command as segments (one command each, ending at an unquoted ; & | newline) of words with their quote parts and
 * positions, a quoted-delimiter heredoc noted with its body; or null when anything is not read with confidence:
 * `$(`, backticks, parentheses, a `#` comment, CR, `<<-`, an unquoted delimiter, two heredocs, no terminator line. */
function scanShell(text) {
  if (text.includes('\r')) return null
  const n = text.length
  const segs = []
  let seg = { words: [], op: '', heredoc: null }
  let word = null
  let pending = null
  let heredocs = 0
  const begin = (i) => {
    word ??= { start: i, end: i, raw: '', parts: [], redirect: false }
  }
  const endWord = (i) => {
    if (!word) return
    word.end = i
    word.raw = text.slice(word.start, i)
    seg.words.push(word)
    word = null
  }
  const endSeg = (i, op) => {
    endWord(i)
    seg.op = op
    if (seg.words.length || seg.heredoc) segs.push(seg)
    seg = { words: [], op: '', heredoc: null }
  }
  for (let i = 0; i < n; i++) {
    const c = text[i]
    if (c === '\\') {
      if (text[i + 1] === '\n' && pending) return null
      begin(i)
      i++
    } else if (c === "'") {
      const j = text.indexOf("'", i + 1)
      if (j < 0 || (pending && text.slice(i, j).includes('\n'))) return null
      begin(i)
      word.parts.push({ q: "'", from: i + 1, to: j })
      i = j
    } else if (c === '"') {
      let j = i + 1
      for (; j < n && text[j] !== '"'; j++) {
        if (text[j] === '\\') j++
        else if (text[j] === '`' || (text[j] === '$' && text[j + 1] === '(')) return null
      }
      if (j >= n || (pending && text.slice(i, j).includes('\n'))) return null
      begin(i)
      word.parts.push({ q: '"', from: i + 1, to: j })
      i = j
    } else if (c === '`' || c === '(' || c === ')') return null
    else if (c === '$' && (text[i + 1] === '(' || text[i + 1] === "'" || text[i + 1] === '"')) return null
    else if (c === '#' && !word) return null
    else if (c === ' ' || c === '\t') endWord(i)
    else if (c === '\n') {
      endSeg(i, '\n')
      if (pending) {
        let found = -1
        for (let ls = i + 1; ls <= n; ) {
          let le = text.indexOf('\n', ls)
          if (le < 0) le = n
          if (text.slice(ls, le) === pending.delim) {
            found = ls
            break
          }
          ls = le + 1
        }
        if (found < 0) return null
        pending.heredoc.bodyFrom = i + 1
        pending.heredoc.bodyTo = found
        i = found + pending.delim.length - 1
        pending = null
      }
    } else if (c === ';') endSeg(i, ';')
    else if (c === '|') {
      if (word && text[i - 1] === '>') continue
      if (text[i + 1] === '|') endSeg(i++, '||')
      else if (text[i + 1] === '&') endSeg(i++, '|&')
      else endSeg(i, '|')
    } else if (c === '&') {
      if (word && /[<>]$/.test(text.slice(word.start, i))) continue
      if (text[i + 1] === '>') {
        begin(i)
        word.redirect = true
      } else if (text[i + 1] === '&') endSeg(i++, '&&')
      else endSeg(i, '&')
    } else if (c === '<' || c === '>') {
      if (c === '<' && text[i + 1] === '<') {
        if (text[i + 2] === '<') {
          begin(i)
          word.redirect = true
          i += 2
          continue
        }
        if (text[i + 2] === '-') return null
        let j = i + 2
        while (text[j] === ' ' || text[j] === '\t') j++
        const q = text[j]
        const k = q === "'" || q === '"' ? text.indexOf(q, j + 1) : -1
        const delim = k < 0 ? '' : text.slice(j + 1, k)
        if (!/^\w+$/.test(delim) || heredocs++ > 0) return null
        endWord(i)
        seg.heredoc = { delim, bodyFrom: -1, bodyTo: -1 }
        pending = seg
        pending.delim = delim
        i = k
      } else {
        begin(i)
        word.redirect = true
      }
    } else begin(i)
  }
  endSeg(n, '')
  return pending ? null : segs
}

/** An option word with its quotes and backslashes taken out, as the shell would pass it. */
const runsRaw = (x) => runsProgram(x.replace(/["'\\]/g, ''))

/** Whether a segment writes anywhere: any redirect word holding `>` (`>f`, `>>f`, `&>f`, `>&f`, `>|f`, `1<>f`), except
 * a plain digit dup (`>&2`, `2>&1`). A write puts the words where a later command can run them. */
const writesSomewhere = (seg) => seg.words.some((w) => w.redirect && w.raw.includes('>') && !/^[12]?>&[12]$/.test(w.raw))

/** Whether the command has a shell-wide or group-wide write the per-segment check cannot see: `exec`, a process
 * substitution, a `{ }` group, or a redirect with `>` other than a dup between 1 and 2 or a send to /dev/null. */
const writesBeyondSegment = (segs) =>
  segs.some((seg) =>
    seg.words.some((w) => {
      const bare = w.raw.replace(/["'\\]/g, '')
      if (w.redirect) return w.raw.includes('>') && !/^(?:[12]?>&[12]|[12]?>\/dev\/null|&>\/dev\/null)$/.test(w.raw)
      return bare === 'exec' || bare === '{' || bare === '}' || /^[<>]\(/.test(w.raw)
    }),
  )

/** The words of a segment that are not redirections or their targets, as indexes into seg.words. */
function operands(seg, from) {
  const out = []
  for (let k = from; k < seg.words.length; k++) {
    const w = seg.words[k]
    if (w.redirect) {
      if (REDIRECT_ONLY.test(w.raw)) k++
    } else out.push(k)
  }
  return out
}

/** Where a grep-like command's search patterns are, as indexes into seg.words; null when its options are not all known
 * (an option with a value, such as -f or -A, could put a file where a pattern is expected). */
function patternWords(seg, from) {
  const ops = operands(seg, from)
  const patterns = []
  let positional = -1
  let ended = false
  for (let m = 0; m < ops.length; m++) {
    const a = seg.words[ops[m]].raw
    if (ended) {
      if (positional < 0) positional = ops[m]
      continue
    }
    if (a === '--') ended = true
    else if (a === '-e' || a === '--regexp' || SHORT_FLAGS_E.test(a)) {
      if (m + 1 >= ops.length) return null
      patterns.push(ops[++m])
    } else if (SHORT_FLAGS.test(a) || LONG_FLAGS.has(a) || (/^--(include|exclude|exclude-dir)=/.test(a) || (LONG_FLAGS.has(a.split('=')[0]) && a.includes('=') && !NOT_PLAIN_OPTION.test(a)))) continue
    else if (a.startsWith('-')) return null
    else if (positional < 0) positional = ops[m]
  }
  if (patterns.length) return patterns
  return positional >= 0 ? [positional] : []
}

// Positions where a mention of a .env or secrets path cannot read or change the file (the only ones listed; every
// other position keeps asking). Each is [start, end, 'X'] to take out of the text the .env rule sees.
const LISTERS = new Set(['ls', 'dir', 'get-childitem', 'gci'])
const EXCLUDE_PATHSPEC = /^:(?:\(exclude[^\s;&|<>$`()]*\)|[!^])[^\s;&|<>$`'"\\()]*$/
const MESSAGE_OPTIONS = { log: new Set(['--grep', '--format', '--pretty', '--author']) }
// git commit options that take no value: only past these is a `-m` word certainly the message flag.
const COMMIT_NO_VALUE = new Set(['--amend', '--no-verify', '--allow-empty', '--no-edit', '--quiet', '--all', '--signoff', '--verbose'])

/** The [start, end, 'X'] edits for the message values of a git commit segment (git commit is at raw[at]). Every option
 * before a `-m` must be a known no-value flag: an option with a value (-C, --author, -t, -c, --fixup ...) could make the
 * next `-m` word its value, and git would then read the word after it as a pathspec. Stops at the first other word. */
function commitMessageEdits(seg, raw, at) {
  const out = []
  const ops = operands(seg, at + 1)
  for (let m = 0; m < ops.length; m++) {
    const a = raw[ops[m]]
    const w = seg.words[ops[m]]
    if (a === '-m' || a === '--message') {
      if (m + 1 >= ops.length) break
      const v = seg.words[ops[++m]]
      out.push([v.start, v.end, 'X'])
    } else if (a.startsWith('--message=')) out.push([w.start + 10, w.end, 'X'])
    else if (a.startsWith('--author=')) out.push([w.start + 9, w.end, 'X']) // attached value: cannot swallow the next word
    else if (COMMIT_NO_VALUE.has(a) || /^-[qasvn]+$/.test(a)) continue
    else break
  }
  return out
}

const MESSAGE_SUBS = new Set(['add', 'commit', 'tag', 'notes'])
/** Whether every segment is a git command that cannot carry message text anywhere a shell reads it: add, commit, tag, notes
 * add, or a read-only git command, with no pipe on either side, no write redirect and no option that runs a program. Only then
 * is message text (heredoc bodies, -m values) blanked; any other command might read it back. */
function messageOnly(segs) {
  if (writesBeyondSegment(segs)) return false
  return segs.every((seg, i) => {
    const raw = seg.words.map((w) => w.raw)
    if (seg.op === '|' || seg.op === '|&' || segs[i - 1]?.op === '|' || segs[i - 1]?.op === '|&') return false
    // A plain `cd <folder>` only changes folder: it cannot read message text back.
    if (raw[0] === 'cd' && raw.length === 2 && !seg.words[1].redirect && /^[A-Za-z0-9._+@,=:/\\-]+$/.test(raw[1])) return true
    if (raw[0] !== 'git' || raw.some(runsRaw) || writesSomewhere(seg)) return false
    const at = gitSubAt(raw, 0)
    if (at < 0 || raw.slice(1, at).some((x) => x === '-p' || x === '--paginate')) return false
    if (raw[at] === 'notes') return raw.slice(at + 1).some((x) => x === 'add' || x === 'append')
    return MESSAGE_SUBS.has(raw[at]) || READ_ONLY_GIT.has(raw[at])
  })
}

/** The edits for one segment's safe mentions: operands of a lister or an existence test (when its output is not piped
 * on, since `ls .env | xargs cat` would read), exclude pathspecs, and git log/commit message text values. */
function safeMentions(seg, raw, cmd, prev, msgOk) {
  const edits = []
  const w = seg.words
  // Any substitution anywhere could feed a reader from this command's text: nothing is relaxed.
  // Any `$` (`$_`, `${F:=.env}`, `$F`) can carry a mentioned path into a later reader.
  if (/\$|`|<\(|>\(/.test(cmd)) return edits
  const mark = (k) => edits.push([w[k].start, w[k].end, 'X'])
  // Output can reach another command or a file: a pipe on either side, or any write redirect but an error one.
  const isPipe = (op) => op === '|' || op === '|&'
  const piped =
    isPipe(seg.op) ||
    (prev && isPipe(prev.op)) ||
    seg.words.some((x) => x.redirect && x.raw.includes('>') && !/^(?:[12]?>\/dev\/null|2>&1)$/.test(x.raw)) ||
    raw.some((x) => x.replace(/["'\\]/g, '').toLowerCase() === 'tee')
  const name = raw[0].toLowerCase()
  if (!piped && LISTERS.has(name)) for (const k of operands(seg, 1)) mark(k)
  else if (!piped && name === 'test' && w.length === 3 && /^-[efds]$/.test(raw[1]) && !w[2].redirect) mark(2)
  else if (!piped && name === '[' && w.length === 4 && /^-[efds]$/.test(raw[1]) && raw[3] === ']' && !w[2].redirect) mark(2)
  else if (!piped && name === 'test-path') for (const k of operands(seg, 1)) if (!raw[k].startsWith('-')) mark(k)
  // grep and rg exclude values only narrow a search: --exclude=V, --exclude-dir=V, and an rg glob that starts with `!`.
  // Only a word in option position counts: before any `--`, and not right behind another option word (which could take
  // it as its value, as `grep -f` or `rg -e` do), and with no `..` that could climb out of a folder as a path.
  if (GREP_COMMANDS.has(raw[0]) && !raw.some(runsRaw)) {
    const unq = (s) => s.replace(/^["']/, '').replace(/["']$/, '')
    for (let k = 1; k < w.length; k++) {
      if (w[k].redirect) continue
      if (raw[k] === '--') break
      // Bundles of flags that take no value (grep -rn, rg -il) are fine behind; any other option word is not.
      const noValue = raw[0] === 'rg' ? /^-[nilvcHoswxFPqIuSzL]+$/ : /^-[rRnilLvcHhoswxFEPqIZ]+$/
      if (k > 1 && raw[k - 1].startsWith('-') && !noValue.test(raw[k - 1])) continue
      if (raw[k].includes('..') || (k + 1 < w.length && /^-(g|-glob)$/.test(raw[k]) && raw[k + 1].includes('..'))) continue
      const eq = raw[k].indexOf('=')
      if (eq > 0 && /^--(exclude|exclude-dir)$/.test(raw[k].slice(0, eq))) edits.push([w[k].start + eq + 1, w[k].end, 'X'])
      else if (raw[0] === 'rg') {
        if ((raw[k] === '-g' || raw[k] === '--glob') && k + 1 < w.length && !w[k + 1].redirect && unq(raw[k + 1]).startsWith('!')) mark(++k)
        else if (/^--glob=['"]?!/.test(raw[k])) edits.push([w[k].start + 7, w[k].end, 'X'])
        else if (/^-g['"]?!/.test(raw[k])) edits.push([w[k].start + 2, w[k].end, 'X'])
      }
    }
  }
  if (raw[0] === 'git') for (let k = 1; k < w.length; k++) if (!w[k].redirect && EXCLUDE_PATHSPEC.test(raw[k].replace(/^["']/, '').replace(/["']$/, ''))) mark(k)
  if (raw[0] === 'git' && !raw.some(runsRaw)) {
    const at = gitSubAt(raw, 0)
    // A commit message is data only when the whole command is message-only (see messageOnly), and only the -m values
    // that commitMessageEdits can prove are messages.
    if (at >= 0 && raw[at] === 'commit') {
      if (msgOk) for (const e of commitMessageEdits(seg, raw, at)) edits.push(e)
    } else if (at >= 0 && MESSAGE_OPTIONS[raw[at]]) {
      const options = MESSAGE_OPTIONS[raw[at]]
      const ops = operands(seg, at + 1)
      for (let m = 0; m < ops.length; m++) {
        const a = raw[ops[m]]
        const eq = a.indexOf('=')
        if (a === '--') break
        // --pretty and --format take a value only as --opt=value; spaced, the next word is a path.
        if (options.has(a) && a !== '--pretty' && a !== '--format') {
          if (m + 1 < ops.length) mark(ops[++m])
        } else if (eq > 0 && a.startsWith('--') && options.has(a.slice(0, eq)))
          edits.push([w[ops[m]].start + eq + 1, w[ops[m]].end, 'X'])
      }
    }
  }
  return edits
}

/** The shell text as the rules should read it: { env, shell }. `env` has heredoc bodies and search patterns taken out;
 * `shell` also has the quoted words of data-only commands (echo, printf, grep, git log) emptied. Both are `cmd` itself
 * when anything is in doubt. */
function relax(cmd) {
  const none = { env: cmd, shell: cmd, data: cmd }
  const segs = scanShell(cmd)
  if (!segs) return none
  const msgOk = messageOnly(segs) // message text is blanked only in a command where nothing can read it back
  const envEdits = []
  const shellEdits = []
  const bodyEdits = [] // commit-message heredoc bodies, blanked in every view
  const messageEdits = [] // commit -m operands, blanked in the shell view
  for (const [si, seg] of segs.entries()) {
    const raw = seg.words.map((w) => w.raw)
    if (COMPOUND_WORDS.has(raw[0])) return none
    // A command word that is a variable, or eval, source or `.`, runs text built at run time: nothing is data.
    if (/^["']?\$/.test(raw[0] ?? '') || ['eval', 'source', '.'].includes(raw[0])) return none
    // A heredoc body is text a later command may run or load, and a file's use cannot be followed: it is scanned as is,
    // except when the segment is a git commit reading its message from stdin, where the body is only message text.
    if (seg.heredoc) {
      if (!msgOk || !messageFromStdin(raw)) return none
      bodyEdits.push([seg.heredoc.bodyFrom, seg.heredoc.bodyTo])
    }
    // A command name can be rebound, or its lookup changed, so a data command's name is no longer trusted.
    if (/^["']?[A-Za-z_]\w*\+?=/.test(raw[0] ?? '') || REBINDERS.has((raw[0] ?? '').replace(/["'\\]/g, ''))) return none
    if (!raw.length) continue
    for (const e of safeMentions(seg, raw, cmd, segs[si - 1], msgOk)) envEdits.push(e)
    if (raw[0] === 'git' && !raw.some(runsRaw)) {
      const at = gitSubAt(raw, 0)
      if (msgOk && at >= 0 && raw[at] === 'commit') for (const e of commitMessageEdits(seg, raw, at)) messageEdits.push(e)
    }
    let from = 1
    let git = false
    if (raw[0] === 'git') {
      const at = gitSubAt(raw, 0)
      if (at < 0 || !['log', 'grep'].includes(raw[at].toLowerCase())) continue
      git = raw[at].toLowerCase()
      from = at + 1
    } else if (!DATA_COMMANDS.has(raw[0])) continue
    const grep = GREP_COMMANDS.has(raw[0]) || git === 'grep'
    const patterns = grep ? patternWords(seg, from) : []
    for (const k of patterns ?? []) envEdits.push([seg.words[k].start, seg.words[k].end, 'PAT'])
    // Quoted words are data only when the output goes nowhere a shell reads: not a pipe, and no write redirect at all.
    // echo and printf with an option other than -n, -e, -E (printf -v sets a variable) are not plain output.
    const optionsOk = grep || git || operands(seg, from).every((k) => !seg.words[k].raw.startsWith('-') || /^-[neE]+$/.test(seg.words[k].raw))
    if (seg.op === '|' || seg.op === '|&' || !optionsOk || raw.some(runsRaw) || (grep && patterns === null)) continue
    if (writesSomewhere(seg)) continue
    const ops = new Set(operands(seg, from))
    for (let k = from; k < seg.words.length; k++) {
      if (!ops.has(k)) continue
      for (const p of seg.words[k].parts) if (p.to > p.from) shellEdits.push([p.from, p.to, ''])
    }
  }
  const apply = (edits, base) => {
    let out = base
    let floor = Infinity
    for (const [a, b, s] of edits.sort((x, y) => y[0] - x[0] || y[1] - x[1])) {
      if (b > floor) continue // overlaps an edit already made
      out = out.slice(0, a) + s + out.slice(b)
      floor = a
    }
    return out
  }
  // Blank a body with spaces, keeping its line breaks, so every other offset and line stays where it was.
  const blank = (text) => {
    let out = text
    for (const [a, b] of bodyEdits) out = out.slice(0, a) + out.slice(a, b).replace(/[^\n]/g, ' ') + out.slice(b)
    return out
  }
  const blanked = blank(cmd)
  return {
    env: apply(envEdits, blanked),
    shell: writesBeyondSegment(segs) ? blanked : apply([...shellEdits, ...messageEdits], blanked),
    data: apply(messageEdits, blanked)
  }
}

/** Whether a git segment (words as written) reads its message from stdin: commit, tag or notes add with `-F -`. */
function messageFromStdin(raw) {
  if (raw[0] !== 'git' || raw.some(runsRaw)) return false
  const at = gitSubAt(raw, 0)
  if (at < 0) return false
  const sub = raw[at]
  if (!(sub === 'commit' || sub === 'tag' || (sub === 'notes' && raw.slice(at + 1).some((x) => x === 'add' || x === 'append')))) return false
  for (let k = at + 1; k < raw.length; k++) {
    const a = raw[k]
    if (a === '--') return false
    if (a === '--file=-' || a === '-F-' || ((a === '--file' || /^-[A-Za-z]*F$/.test(a)) && raw[k + 1] === '-')) return true
  }
  return false
}

/** The command as one rule-reading view: relaxed for Bash, as it is for any other tool. */
const shellView = (tool, cmd) => (tool === 'Bash' ? relax(cmd) : { env: cmd, shell: cmd, data: cmd })

/** The command a match sits in, from where its command starts to where it ends, for a refusal to name. */
function clip(text, m) {
  const start = Math.max(text.lastIndexOf(';', m.index), text.lastIndexOf('&', m.index), text.lastIndexOf('|', m.index), text.lastIndexOf('\n', m.index)) + 1
  const end = text.slice(m.index + m[0].length).search(/[;&|\n]/)
  return text.slice(start, end < 0 ? undefined : m.index + m[0].length + end).trim()
}
const QUOTED = /"[^"]*"|'[^']*'/g

/** Duck-typed like a RegExp (test), and match: the matched command text or null. Gets the whole command, quotes kept. */
const PUSH_RULE = {
  match(cmd) {
    const s = GIT_CONFIG_SMUGGLE.exec(cmd)
    if (s) return clip(cmd, s)
    const bare = stripReadOnlyGit(cmd.replace(QUOTED, '""'))
    const p = PUSH_WORD.exec(bare)
    if (p) return clip(bare, p)
    const hit = {}
    return wordsPush(cmd, 0, 'push', hit) ? hit.text || cmd : null
  },
  test(cmd) {
    return this.match(cmd) !== null
  }
}

// The old merge pattern, still run unchanged on the command with quoted text blanked: it asks when main or master is named.
const MERGE_NAMING_MAIN = /\bgit\b[^\n;&|]*\bmerge\b(?!-base(?![-\w]))[^\n;&|]*\b(main|master)\b|\bgit\b[^\n;&|]*\b(checkout|switch)\s+(main|master)\b[\s\S]*\bmerge\b(?!-base(?![-\w]))/i

/** Duck-typed like a RegExp: gets the whole command, quotes kept. Any real `git merge` asks, whatever branch it
 * names, since the branch checked out is not in the command. */
const MERGE_RULE = {
  match(cmd) {
    const bare = cmd.replace(QUOTED, '""')
    const p = MERGE_NAMING_MAIN.exec(bare)
    if (p) return clip(bare, p)
    const hit = {}
    return wordsMerge(cmd, hit) ? hit.text || cmd : null
  },
  test(cmd) {
    return this.match(cmd) !== null
  }
}

const NAME_FROM_DATA = 'setting a variable whose name comes from a variable or a substitution (bash reads an array subscript in the name as a command)'
const SETTERS_READ = new Set(['read', 'mapfile', 'readarray', 'getopts'])
const SETTERS_DECLARE = new Set(['declare', 'typeset', 'local', 'export', 'readonly', 'unset'])
const COMMAND_START_WORDS = new Set(['while', 'until', 'do', 'then', 'else', 'if', 'elif', '!'])
/** Duck-typed like a RegExp: gets the whole command, quotes kept. Asks for a setter whose name is not literal: `printf -v`,
 * `read`, `mapfile`, `readarray` or `getopts` with a `$` word, `declare`/`typeset`/`local`/`export`/`readonly`/`unset` with
 * a word that starts with `$`, `[`, `[[` or `test` with `-v` and a `$` word. Quotes and backslashes are stripped from words. */
const NAME_FROM_DATA_RULE = {
  match(cmd) {
    for (const seg of String(cmd).split(/[;&|\n(){}`]/)) {
      const words = seg.trim().split(/\s+/).map((w) => w.replace(/["'\\]/g, '')).filter(Boolean)
      const dollar = (w) => w.includes('$')
      // A setter word anywhere in the segment counts (behind IFS=, builtin, command, time, a loop word).
      for (let at = 0; at < words.length; at++) {
        if (COMMAND_START_WORDS.has(words[at])) continue
        const name = baseName(words[at])
        const rest = words.slice(at + 1)
        let hit = false
        if (name === 'printf') hit = rest.some((w, i) => (w === '-v' && dollar(rest[i + 1] ?? '')) || (w.startsWith('-v') && dollar(w.slice(2))))
        else if (SETTERS_READ.has(name)) hit = rest.some(dollar)
        else if (SETTERS_DECLARE.has(name)) hit = (rest.some(dollar) && rest.some((w) => w.startsWith('-'))) || rest.some((w) => /[$[]/.test(w.split('=')[0]))
        else if (name === '[' || name === '[[' || name === 'test') hit = rest.some((w, i) => w === '-v' && dollar(rest[i + 1] ?? ''))
        if (hit) return seg.trim()
      }
    }
    return null
  },
  test(cmd) {
    return this.match(cmd) !== null
  }
}

const ARITH_ON_DATA = 'reading data and then doing arithmetic or a subscript (bash runs a command named in an array subscript)'
const READS_DATA = /(?:^|[\s;&|(`{])(?:read|mapfile|readarray)(?=[\s;&|)`}]|$)/
const DOES_ARITH = /\$\[|\$\(\(|(?:^|[\s;&|(`{])\(\(|\[\[|\$\{[A-Za-z_]\w*(?:\[|:)|(?:^|[\s;&|(`{])let(?=\s)/
/** Asks for a command that reads data (read, mapfile, readarray) and also does arithmetic or a subscript. */
const ARITH_ON_DATA_RULE = {
  match(cmd) {
    const t = String(cmd).replace(/["'\\]/g, '')
    return READS_DATA.test(t) && DOES_ARITH.test(t) ? t.trim() : null
  },
  test(cmd) {
    return this.match(cmd) !== null
  }
}
const DATA_AS_GIT_WORD = 'a variable read from data used as a git argument (it word-splits into git options such as --output)'
/** A special parameter: `$_ $@ $* $0-$9 $? $$ $!`, `$IFS`, `${IFS}`. */
const SPECIAL_PARAMETER = /\$(?:[_@*0-9?$!#-]|IFS\b)|\$\{(?:[_@*?$!#-]|[0-9]+|IFS)\}/
/** A name assigned from a substitution (`x=$(...)`, x=`...`): data, like what read gives. */
const ASSIGNED_FROM_SUBST = /(?:^|[\s;&|(`{])[A-Za-z_]\w*\+?=(?:\$\(|`)/
const IFS_WITH_GIT = 'running git while setting IFS (a changed IFS splits a variable into git options)'
/** Asks for a command that runs git and also sets IFS in any way (`IFS=`, `for IFS`, `read IFS`, `declare IFS`, `printf -v IFS`). */
const IFS_WITH_GIT_RULE = {
  match(cmd) {
    const t = String(cmd)
    // Quotes and backslashes removed, so `I""FS` and `I\FS` count as IFS.
    const bare = t.replace(/["'\\]/g, '')
    return /(?:^|[\s;&|(`{])git(?=[\s;&|)`}]|$)/.test(bare) && /(?<![$\w{])IFS(?!\w)/.test(bare) ? t.trim() : null
  },
  test(cmd) {
    return this.match(cmd) !== null
  }
}
/** Asks for a command that gives git a word holding a `$` after data was read (any `$`, anywhere in the word), and, with
 * no read at all, a word holding a special parameter. */
const DATA_AS_GIT_WORD_RULE = {
  match(cmd) {
    const t = String(cmd)
    const bare = t.replace(/["'\\]/g, '')
    const reads = READS_DATA.test(bare) || ASSIGNED_FROM_SUBST.test(bare)
    for (const seg of t.split(/[;&|\n()`]/)) {
      const words = seg.trim().split(/\s+/).map((w) => w.replace(/["'\\]/g, ''))
      const at = words.findIndex((w) => baseName(w) === 'git')
      // A brace expansion (`{a,b}`, `{1..3}`) in a git word can build an option.
      const braces = (w) => /\{[^}]*(?:,|\.\.)[^}]*\}/.test(w.replace(/\$\{[A-Za-z_]\w*\}/g, ''))
      if (at >= 0 && words.slice(at + 1).some((w) => (reads ? w.includes('$') : SPECIAL_PARAMETER.test(w)) || braces(w))) return seg.trim()
    }
    return null
  },
  test(cmd) {
    return this.match(cmd) !== null
  }
}

/** True when onCommand(words) is true for any command in the text, or onText(text) for any text read: the same walk as
 * wordsPush (both readings, `$( )` and backtick subs, words holding a space or `;&|`, assignment values). Past MAX_DEPTH: true. */
function anyShellCommand(text, depth, onCommand, onText = null, skipRereadOf = null) {
  if (depth > MAX_DEPTH) return true
  if (onText && onText(text)) return true
  const plain = shellWords(text)
  const read = shellWords(text, true)
  const seen = new Set()
  const commands = [...plain.commands, ...read.commands].filter((w) => !seen.has(JSON.stringify(w)) && seen.add(JSON.stringify(w)))
  for (const sub of new Set([...plain.subs, ...read.subs])) if (anyShellCommand(sub, depth + 1, onCommand, onText, skipRereadOf)) return true
  for (const w of commands) {
    if (onCommand(w)) return true
    // skipRereadOf(w): a command that never runs its arguments, so its words are not reread as commands (subs above still are).
    if (skipRereadOf && skipRereadOf(w)) continue
    for (const x of w) {
      if (x !== text && /[\s;&|\n]/.test(x) && anyShellCommand(x, depth + 1, onCommand, onText, skipRereadOf)) return true
      if (ASSIGNMENT.test(x) && anyShellCommand(x.slice(x.indexOf('=') + 1), depth + 1, onCommand, onText, skipRereadOf)) return true
    }
  }
  return false
}
/** Duck-typed rule from a walk: asks when onCommand (or onText) is true anywhere; the text is the command it names.
 * skipRereadOf(words), optional: true for a command whose argument words must not be reread as commands. */
function walkRule(onCommand, onText = null, skipRereadOf = null) {
  return {
    match(cmd) {
      const t = String(cmd)
      let at = ''
      const found = anyShellCommand(t, 0, (w) => (onCommand(w) ? ((at = w.join(' ')), true) : false), onText && ((x) => (onText(x) ? ((at = x), true) : false)), skipRereadOf)
      return found ? at.trim() || t.trim() : null
    },
    test(cmd) {
      return this.match(cmd) !== null
    }
  }
}

const GIT_RUNS_CONFIG = 'running git with a setting or an option that can run a program (-c key=value, --config-env, -O, --open-files-in-pager, --output)'
/** Asks for a git word followed by `-c key=value` (not harmless, or a value from a variable or substitution), `--config-env`, or an option that runs a program. */
const GIT_RUNS_CONFIG_RULE = walkRule((w) => {
  for (let i = 0; i < w.length; i++) {
    if (baseName(w[i]) !== 'git') continue
    for (let n = i + 1; n < w.length; n++) {
      const x = w[n]
      const cfg = x === '-c' ? (w[n + 1] ?? '') : /^-c./.test(x) ? x.slice(2) : null
      if (cfg !== null && ((cfg.includes('=') && !HARMLESS_CONFIG.test(cfg)) || /[$`]/.test(cfg))) return true
      if (x.startsWith('--config-env') || x.startsWith('--exec-path=') || runsProgram(x)) return true
    }
  }
  return false
})

const AWK_HIDDEN_PROGRAM = 'running awk with a program that cannot be read (from a file, an option, a variable or a substitution)'
/** The commands of a raw text as raw tokens, quotes and backslashes kept (shellWords drops them). Split at an unquoted
 * newline ; & | ( ) < >, tokens at unquoted whitespace. */
function rawCommands(text) {
  const commands = []
  let cur = []
  let tok = ''
  let has = false
  const endTok = () => {
    if (has) cur.push(tok)
    tok = ''
    has = false
  }
  const endCommand = () => {
    endTok()
    if (cur.length) commands.push(cur)
    cur = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1
      const end = Math.min(j, text.length - 1)
      tok += text.slice(i, end + 1)
      i = end
      has = true
    } else if (c === '\\') {
      tok += text.slice(i, i + 2)
      i++
      has = true
    } else if (c === ' ' || c === '\t' || c === '\r') endTok()
    else if ('\n;&|()<>'.includes(c)) endCommand()
    else {
      tok += c
      has = true
    }
  }
  endCommand()
  return commands
}
/** True when an awk word in the raw text has a program that is not one whole single-quoted string or a plain word, or
 * takes its program from an option, or has none. Only -F, -v and `--` are read past. */
function awkProgramHidden(text) {
  for (const toks of rawCommands(text)) {
    for (let k = 0; k < toks.length; k++) {
      const name = shellWords(toks[k]).commands[0]?.[0] ?? ''
      if (!AWK_WORDS.has(baseName(name))) continue
      let p = k + 1
      let program = null
      for (; p < toks.length; p++) {
        const a = toks[p]
        if (a === '--') program = toks[p + 1]
        else if (a === '-F' || a === '-v') p++
        else if (/^-[Fv]./.test(a)) continue
        else if (a.startsWith('-') && a.length > 1) return true
        else program = a
        break
      }
      if (typeof program !== 'string') return true
      // One whole single-quoted string, or a plain word with no glob or brace character; either must also pass the awk-content check.
      const visible = /^'[^']*'$/.test(program) ? program.slice(1, -1) : /^[^$`\\'"\s*?[{]+$/.test(program) ? program : null
      if (visible === null || AWK_UNSAFE.test(visible)) return true
    }
  }
  return false
}
/** Asks for an awk word whose program is not visible in the command (see awkProgramHidden). */
const AWK_HIDDEN_PROGRAM_RULE = walkRule(() => false, awkProgramHidden)

const GLOB_COMMAND_WORD = 'a command name with a glob or brace expansion (it can hide the command, as r[m] for rm)'
const GLOB_IN_WORD = /[*?[]|\{[^}]*(?:,|\.\.)[^}]*\}/
const GLOB_STAYS = new Set(['[', '[[', '{', '}'])
const COMMAND_PREFIX_WORDS = new Set(['while', 'until', 'elif', '{'])
const GLOB_WRAPPERS = new Set(['stdbuf', 'setsid', 'winpty', 'ionice', 'chrt', 'taskset', 'flock', 'doas', 'runas', 'watch', 'parallel', 'unbuffer', 'coproc', 'busybox', 'script', 'chroot', 'strace', 'ltrace', 'nohup', 'start'])
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])
const globbed = (x) => !GLOB_STAYS.has(x) && GLOB_IN_WORD.test(x)
const isGlobWrapper = (x) => {
  const b = baseName(x)
  return BEFORE_COMMAND.has(b) || WRAPPER_WORDS.has(b) || COMMAND_PREFIX_WORDS.has(b) || GLOB_WRAPPERS.has(b)
}
// Wrappers that can take one positional argument (a duration, mask, file or priority) before the command.
const WRAPPER_POSITIONAL = new Set(['timeout', 'taskset', 'flock', 'chrt', 'nice', 'ionice', 'watch'])
/** Whether the git words (w, git at index at) run a command given as a word: `bisect run`, `submodule foreach`, `rebase -x`/`--exec`,
 * `difftool -x`/`--extcmd`, and whether that command hides behind a glob. */
function gitRunsGlobbed(w, s) {
  const sub = w[s]
  const rest = w.slice(s + 1)
  if (sub === 'bisect' && rest[0] === 'run') return globCommandWord(rest.slice(1))
  if (sub === 'submodule') {
    const f = rest.indexOf('foreach')
    return f >= 0 && globCommandWord(rest.slice(f + 1).filter((x) => !x.startsWith('-')))
  }
  const flags = sub === 'rebase' ? ['-x', '--exec'] : sub === 'difftool' ? ['-x', '--extcmd'] : null
  if (!flags) return false
  return rest.some((x, n) => {
    if (flags.includes(x)) return globCommandWord(rest.slice(n + 1))
    const eq = x.startsWith('--') ? x.indexOf('=') : x.startsWith('-x') ? 2 : -1
    return eq > 0 && flags.includes(x.slice(0, eq)) && globbed(x.slice(eq + (x[eq] === '=' ? 1 : 0)))
  })
}
/** Whether a command (words w) hides its command word behind a glob or brace expansion. Looks only at the command word (after
 * assignments), through wrappers: every word after a wrapper up to the real command word is checked (an option without `=`
 * may take a value, so the word after it too); for git, a glob up to its subcommand and the command it runs (gitRunsGlobbed). */
function globCommandWord(w) {
  // The command after find's -exec, -execdir, -ok, -okdir.
  if (w.some((x, n) => RUNNING_SINGLE.has(x) && globCommandWord(w.slice(n + 1)))) return true
  let at = w.findIndex((x) => !ASSIGNMENT.test(x))
  while (at >= 0 && at < w.length) {
    if (globbed(w[at])) return true
    if (!isGlobWrapper(w[at])) break
    let positional = WRAPPER_POSITIONAL.has(baseName(w[at])) ? 1 : 0
    let n = at + 1
    for (; n < w.length; n++) {
      if (globbed(w[n])) return true
      if (ASSIGNMENT.test(w[n])) continue
      if (w[n].startsWith('-') && w[n].length > 1) {
        if (!w[n].includes('=') && w[n] !== '--') {
          n++
          if (globbed(w[n] ?? '')) return true
        }
      } else if (positional > 0) positional--
      else break
    }
    at = n
  }
  if (at < 0 || at >= w.length) return false
  if (baseName(w[at]) === 'git') {
    for (let n = at + 1; n < w.length; n++) {
      if (globbed(w[n])) return true
      if (GIT_VALUE_OPTIONS.has(w[n])) {
        n++
        if (globbed(w[n] ?? '')) return true
      } else if (!w[n].startsWith('-')) return gitRunsGlobbed(w, n)
    }
  }
  return false
}
/** Asks when the command word of a simple command holds `*`, `?`, `[` or a brace expansion. */
const GREP_ONLY_WORDS = new Set(['grep', 'egrep', 'fgrep'])
const GLOB_COMMAND_WORD_RULE = walkRule(globCommandWord, null, (w) => {
  const at = w.findIndex((x) => !ASSIGNMENT.test(x))
  return at >= 0 && GREP_ONLY_WORDS.has(baseName(w[at]))
})

const PROGRAM_VARIABLE = 'setting a variable that git or a pager can run as a program (GIT_*, PAGER, EDITOR, VISUAL, SSH_ASKPASS, LESSOPEN, LESSCLOSE)'
const PROGRAM_VARIABLE_WORD = /^(?:GIT_[A-Z0-9_]*|PAGER|EDITOR|VISUAL|SSH_ASKPASS|LESSOPEN|LESSCLOSE)(?:=|$)/i
const PROGRAM_VARIABLE_OK = new Set(['GIT_PAGER=cat', 'PAGER=cat', 'GIT_PAGER=', 'PAGER='])
/** Asks for any word that is, or assigns, a program variable (assignment, env, export, declare, printf -v, read), except a pager set to cat or to nothing. */
const PROGRAM_VARIABLE_RULE = walkRule((w) => w.some((x) => PROGRAM_VARIABLE_WORD.test(x) && !PROGRAM_VARIABLE_OK.has(x)))

/** [reason, test, also look inside quotes] for shell commands. */
const COMMAND_RULES = [
  ['pushing to a git remote', PUSH_RULE, true],
  // Every merge form except `git merge-base`, which only reads.
  ['merging into main or master', MERGE_RULE, true],
  [NAME_FROM_DATA, NAME_FROM_DATA_RULE, true],
  [ARITH_ON_DATA, ARITH_ON_DATA_RULE, true],
  [DATA_AS_GIT_WORD, DATA_AS_GIT_WORD_RULE, true],
  [IFS_WITH_GIT, IFS_WITH_GIT_RULE, true],
  ['writing to a file named after /dev/null (a quote or a word right behind it)', /\/dev\/null[^\s;&|)<>]/],
  ['rewriting git history on a remote', /\bgit\b[^\n;&|]*\b(reset\s+--hard\s+origin|push\s+--force|push\s+-f)\b/i],
  ['a GitHub CLI change (repos, PRs, releases, issues)', /\bgh\s+(repo\s+(create|delete|edit|rename)|pr\s+(create|merge|close)|release\s+create|issue\s+(create|close)|api\s+-X\s*(POST|PUT|PATCH|DELETE))/i],
  ['deleting files recursively', /\brm\s+-[a-z]*r[a-z]*f?\b|\brm\s+-[a-z]*f[a-z]*r\b|Remove-Item\b[^\n]*-Recurse|\brmdir\s+\/s\b|\bdel\s+\/s\b/i],
  ['reading or changing a .env or secrets file', /(^|[\s"'/\\=<>:])\.env(\.[\w-]+)?\b|(^|[\s"'/\\=<>:])secrets?[/\\]/i, true, true],
  ['sending mail', /\b(Send-MailMessage|sendmail|smtp)\b/i],
  ['publishing a package', /\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b/i],
  // Last, so a command that also matches an older rule keeps that rule's reason.
  [GIT_RUNS_CONFIG, GIT_RUNS_CONFIG_RULE, true],
  [AWK_HIDDEN_PROGRAM, AWK_HIDDEN_PROGRAM_RULE, true],
  [GLOB_COMMAND_WORD, GLOB_COMMAND_WORD_RULE, true],
  [PROGRAM_VARIABLE, PROGRAM_VARIABLE_RULE, true]
]

/** [reason, test] pairs for paths a file tool writes or reads. */
const PATH_RULES = [['a .env or secrets file', /(^|[/\\])\.env(\.[\w-]+)?$|[/\\]secrets?[/\\]/i]]

const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read'])

/** One action's approval key: the tool, its input without `description` (wording that changes between runs of the same
 * command; everything else stays, so a sandboxed run's approval cannot unlock an unsandboxed one) and `where`, the
 * project folder (see keyParts). A copy of this lives in src/main/waiting.ts: it must match. */
export function actionKey(tool, input, where = '') {
  let rest = input ?? {}
  if (rest && typeof rest === 'object' && !Array.isArray(rest) && 'description' in rest) {
    const { description: _description, ...others } = rest
    rest = others
  }
  return createHash('sha256')
    .update(tool + '\n' + JSON.stringify(rest) + (where ? '\n' + where : ''))
    .digest('hex')
    .slice(0, 16)
}

/** A folder in one spelling for the key: forward slashes, a drive letter for /c/..., lower case, no trailing slash. */
function whereSpelling(p) {
  const s = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\/([A-Za-z])(?=\/|$)/, '$1:').toLowerCase()
  const t = s.replace(/\/+$/, '')
  return t || (s ? '/' : '')
}

/** Shell input fields that vary between runs of the same command and say nothing about what it does. */
const KEY_DROPPED_SHELL_FIELDS = ['description', 'timeout', 'run_in_background']

/** A shell command for the key: CRLF to LF and trimmed; when scanShell reads it with confidence, also runs of spaces and
 * tabs collapsed to one, except inside quotes, inside a heredoc body and after a backslash. Newlines are never touched. */
function normalizeCommand(command) {
  const text = command.replace(/\r\n/g, '\n').trim()
  const segs = scanShell(text)
  if (!segs) return text
  const keep = []
  for (const seg of segs) {
    for (const w of seg.words) for (const p of w.parts) keep.push([p.from - 1, p.to + 1])
    if (seg.heredoc && seg.heredoc.bodyFrom >= 0) keep.push([seg.heredoc.bodyFrom, seg.heredoc.bodyTo + seg.delim.length])
  }
  keep.sort((a, b) => a[0] - b[0])
  let out = ''
  let k = 0
  for (let i = 0; i < text.length; ) {
    while (k < keep.length && keep[k][1] <= i) k++
    if (k < keep.length && keep[k][0] <= i) {
      out += text.slice(i, keep[k][1])
      i = keep[k][1]
    } else if (text[i] === '\\') {
      out += text.slice(i, i + 2)
      i += 2
    } else if (text[i] === '$' && text[i + 1] === '{') {
      // A parameter expansion keeps its spacing (`${x//  /_}`), nested braces included; unclosed: the rest.
      let depth = 0
      let j = i + 1
      for (; j < text.length; j++) {
        if (text[j] === '\\') j++
        else if (text[j] === '{') depth++
        else if (text[j] === '}' && --depth === 0) break
      }
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (text[i] === ' ' || text[i] === '\t') {
      while (text[i] === ' ' || text[i] === '\t') i++
      out += ' '
    } else out += text[i++]
  }
  return out
}

/** What actionKey is fed for one action: { input, where }. A shell tool's input loses the run-to-run fields (a Bash
 * command is also normalised; PowerShell quotes differently, so its text stays exact); `where` is the project folder (not the cwd, which a change of task moves), so a user's yes holds
 * for the same command from anywhere in the project. Any other tool: the input minus description, no folder. */
export function keyParts(tool, input, cwd, project) {
  let rest = input ?? {}
  const plain = rest && typeof rest === 'object' && !Array.isArray(rest)
  if (!SHELL_TOOLS.has(tool)) {
    if (plain && 'description' in rest) {
      const { description: _description, ...others } = rest
      rest = others
    }
    return { input: rest, where: '' }
  }
  if (plain) {
    rest = Object.fromEntries(Object.entries(rest).filter(([k]) => !KEY_DROPPED_SHELL_FIELDS.includes(k)))
    // Only Bash: PowerShell quotes differently (a backslash-quote ends a string), so its text stays exact.
    if (tool === 'Bash' && typeof rest.command === 'string') rest.command = normalizeCommand(rest.command)
  }
  // The project folder only when the session's folder is the project or inside it; an added folder keeps its own.
  const proj = whereSpelling(project)
  const here = whereSpelling(cwd)
  const inside = !here || (proj && (here === proj || here.startsWith(proj === '/' ? '/' : proj + '/')))
  return { input: rest, where: inside ? proj || here : here }
}

/** The user's rules from their profile: [{ reason, pattern, kind: 'command' | 'path' }] and read-only folders
 * [{ kind: 'readonly', reason, dir, except: [dirs] }]. A broken file blocks. */
export function readRules(file) {
  if (!file || !existsSync(file)) return []
  const list = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(list)) throw new Error('rules file is not a list')
  return list.map((r) => {
    if (r.kind === 'readonly') {
      const dir = normPath(String(r.dir ?? ''))
      if (!dir) throw new Error('a read-only rule has no folder')
      return { kind: 'readonly', reason: String(r.reason), dir, leads: r.leads === true, mentionBlocks: r.mentionBlocks === true, except: (Array.isArray(r.except) ? r.except : []).map((d) => normPath(String(d))).filter(Boolean) }
    }
    return { reason: String(r.reason), re: new RegExp(String(r.pattern), 'i'), kind: r.kind === 'path' ? 'path' : 'command' }
  })
}

/** A Windows path in one spelling: lower case, backslashes, a drive letter for /e/..., . and .. resolved, no trailing slash. */
export function normPath(p) {
  let s = String(p).trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\').toLowerCase()
  s = s.replace(/^\\(?:mnt\\|cygdrive\\)?([a-z])(?=\\|$)/, '$1:')
  const unc = s.startsWith('\\\\') ? '\\\\' : ''
  const out = []
  for (const seg of s.slice(unc.length).split('\\')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..' && out.length && out[out.length - 1] !== '..' && !/^[a-z]:$/.test(out[out.length - 1])) out.pop()
    else if (seg === '..' && /^[a-z]:$/.test(out[out.length - 1] ?? '')) continue
    else out.push(seg)
  }
  const lead = !unc && s.startsWith('\\') ? '\\' : unc
  return lead + out.join('\\')
}

const under = (p, dir) => p === dir || p.startsWith(dir + '\\')

/** Commands that change files: deleting, moving, copying, writing, redirecting into a file, git changes. */
const WRITES =
  /(^|[\s;&|(])(rm|rmdir|del|erase|mv|move|cp|copy|xcopy|robocopy|ren|rename|mkdir|md|touch|tee|truncate|ln|chmod|attrib)(\.exe)?(?=$|[\s;&|)])|\b(remove-item|move-item|copy-item|rename-item|new-item|set-content|add-content|clear-content|out-file|set-itemproperty|export-csv|expand-archive|compress-archive)\b|\bsed\s+(-[a-z]*i|--in-place)|\bperl\s+-[a-z]*i|>|\bgit\b[^\n;&|]*\b(commit|add|mv|rm|checkout|switch|reset|clean|stash|apply|am|merge|rebase|pull|restore|cherry-pick|revert|init|clone)\b|\b(writefile|write_text|write_bytes|open\([^)]*['"][wa+])/i

const FILE_WRITERS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** A command's text in one spelling, so C:/x, C:\x and /c/x all match a folder. */
const flatten = (cmd) => ' ' + cmd.replace(/\//g, '\\').toLowerCase().replace(/(^|[\s"'=(])\\(?:mnt\\|cygdrive\\)?([a-z])(?=\\)/g, '$1$2:')

/** The command with $VAR, ${VAR}, %VAR%, $env:VAR and ~ replaced by this process's own values (the hook's env). */
function expandEnv(cmd) {
  // Any variable the hook's env has, looked up without regard to case.
  const env = new Map(Object.entries(process.env).map(([k, v]) => [k.toUpperCase(), v]))
  const home = () => env.get('HOME') || env.get('USERPROFILE')
  const value = (name) => {
    const n = name.toUpperCase()
    const v = n === 'HOME' ? home() : env.get(n)
    return v ? v.replace(/\\+$/, '') : undefined
  }
  const sub = (m, name) => value(name) ?? m
  const text = cmd
    // ${X:-d} and ${X:=d}: X's value, or d when X is unset or empty.
    .replace(/\$\{(?:env:)?(\w+):?[-=]([^}]*)\}/gi, (_m, name, d) => value(name) ?? d)
    .replace(/\$\{(?:env:)?(\w+)\}|\$env:(\w+)|\$(\w+)|%(\w+)%/gi, (m, a, b, c, d) => sub(m, a ?? b ?? c ?? d))
    .replace(/(^|[\s"'=(:])~(?=[\\/"'\s]|$)/g, (_m, pre) => pre + (home() || '~'))
  // Substring, replace and other forms are not expanded: walkShell refuses them in a cd or write target (UNRESOLVED).
  return text
}

/** A form expandEnv cannot resolve: ${X%..}, ${X:0:5}, %X:~0%, %X:a=b%, $(...) or `...`. */
const UNRESOLVED = /\$\{\w+[^\w}]|%\w+:(?:~[^%]*|[^%]*=[^%]*)%|\$\(|`/

/** The operator forms by variable name: ${X%..}, ${X:0:5}, %X:~0%. */
const FORM = /\$\{(?:env:)?(\w+)[^}]*\}|%(\w+):[^%]*%/g

/** A variable of this process's env, by name without regard to case; undefined when unset or empty. */
function envValue(name) {
  const n = name.toUpperCase()
  for (const [k, v] of Object.entries(process.env)) if (k.toUpperCase() === n && v) return v.replace(/\\+$/, '')
  return n === 'HOME' ? process.env.USERPROFILE : undefined
}

/** A command that changes the files named as its arguments. */
const FILE_CMDS = new Set(['rm', 'rmdir', 'del', 'erase', 'mv', 'move', 'cp', 'copy', 'xcopy', 'robocopy', 'ren', 'rename', 'mkdir', 'md', 'touch', 'tee', 'truncate', 'ln', 'chmod', 'attrib', 'remove-item', 'move-item', 'copy-item', 'rename-item', 'new-item', 'set-content', 'add-content', 'clear-content', 'out-file', 'set-itemproperty', 'export-csv'])

/** Every . or .. segment in the command's words resolved, so a path with dots flattens to one spelling. */
const resolveDots = (cmd) => cmd.split(/([\s"'=;&|()<>]+)/).map((t) => (/(^|[\\/])\.\.?([\\/]|$)/.test(t) ? normPath(t) : t)).join('')

const CD_WORDS =new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'push-location', 'pop-location', 'sl'])

/** Shell text as words and operators ({ w }, { op }, { redir }). Quoted text stays one word; quoted text that holds
 * commands of its own (bash -c '...', cmd /c "...") is also scanned, in place. */
function shellTokens(text, depth = 0) {
  const out = []
  let word = null
  let quote = ''
  let start = 0
  let inner = []
  const endWord = () => {
    if (word === null) return
    out.push({ w: word })
    for (const s of inner) out.push({ op: true }, ...shellTokens(s, depth + 1), { op: true })
    word = null
    inner = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c !== quote) word += c
      else {
        const s = text.slice(start, i)
        const head = s.trim().split(/\s+/)[0]
        // Whitespace alone rescans only text that opens with a command word: a path with a space in it is one path.
        if (depth < 4 && (/[;&|\n(<>]/.test(s) || CD_WORDS.has(head.toLowerCase()) || (/\s/.test(s.trim()) && !/[\\/:]/.test(head)))) inner.push(s)
        quote = ''
      }
    } else if (c === '"' || c === "'") {
      quote = c
      start = i + 1
      word ??= ''
    } else if (c === '\n' || /[;&|()]/.test(c)) {
      endWord()
      out.push({ op: true })
    } else if (/\s/.test(c)) endWord()
    else if (c === '<' || c === '>') {
      endWord()
      out.push({ redir: true })
    } else word = (word ?? '') + c
  }
  endWord()
  return out
}

/** Follows the running folder through a write command, from cwd. A rule that a moved-into folder or a resolved path
 * lands in is returned; true when a move cannot be resolved; null otherwise. */
function walkShell(cmd, cwd, blocked, above) {
  const toks = shellTokens(cmd)
  let here = normPath(cwd)
  let first = true
  // lost: a cd target could not be resolved, so a relative write target after it cannot be placed.
  let lost = false
  let writer = false
  const rooted = (n) => /^[a-z]:|^\\/.test(n)
  const fill = (w) => w.replace(FORM, (_m, a, b) => envValue(a ?? b) ?? '')
  // A target with an unresolved form: true when it cannot be placed, a rule when it lands in or above one, else null.
  const settle = (w) => {
    if (/\$\(|`/.test(w)) return true
    if (!UNRESOLVED.test(w)) return null
    const s = fill(w)
    const n = normPath(s)
    if (!rooted(n) && !here) return true
    const p = rooted(n) ? n : normPath(here + '\\' + s)
    return blocked(p) ?? above(p) ?? null
  }
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (t.op) first = true
    if (t.op || t.redir) continue
    const isTarget = toks[i - 1]?.redir === true
    if (first && CD_WORDS.has(t.w.toLowerCase())) {
      first = false
      writer = false
      let target
      for (let j = i + 1; j < toks.length && !toks[j].op; j++) {
        const x = toks[j].w
        if (x === undefined || /^(--|-[a-z@]+|\/d)$/i.test(x)) continue
        target = x
        break
      }
      if (target && !/\$\(|`/.test(target) && UNRESOLVED.test(target)) {
        const u = settle(target)
        if (u && u !== true) return u
        target = u === true ? undefined : fill(target)
      }
      if (!target || target === '-' || /[$%`]|^~/.test(target)) {
        lost = true
        here = ''
        continue
      }
      const n = normPath(target)
      if (!rooted(n) && lost) continue
      here = rooted(n) ? n : normPath(here + '\\' + target)
      lost = false
      const hit = blocked(here)
      if (hit) return hit
      continue
    }
    const isCmd = first
    if (first) writer = FILE_CMDS.has(t.w.toLowerCase().replace(/\.exe$/, ''))
    first = false
    if (isTarget || (writer && !isCmd)) {
      const u = settle(t.w)
      if (u) return u
    }
    const p = t.w.replace(/^-*[\w-]+=/, '')
    if (!p || p.startsWith('-')) continue
    const n = normPath(p)
    // After a cd that could not be resolved, only a write (a redirect, or a file command's argument) with a relative target is refused.
    if (lost && !rooted(n) && (isTarget || (writer && !isCmd))) return true
    const hit = rooted(n) ? blocked(n) : here ? blocked(normPath(here + '\\' + p)) : null
    if (hit) return hit
  }
  return null
}

/** A flattened command with \\?\ and \\<any host>\c$\ (also \\?\UNC\<any host>\c$\) spelled as c:\. Over-refusing a remote admin share is fine. */
const unspell = (flat) =>
  flat
    .replace(/\\\\[?.]\\unc\\(?=[^\\\s"'?]+\\[a-z]\$(?:\\|[^\w]|$))/gi, '\\\\')
    .replace(/\\\\[?.]\\/g, '')
    .replace(/\\\\[^\\\s"'?]+\\([a-z])\$(?=\\|[^\w]|$)/gi, '$1:')

/** A path as the file system has it: \\?\ and share spellings undone, then the nearest existing parent resolved
 * (short names, junctions, links) and the rest appended. In normPath's spelling; null when it cannot be placed. */
function canonPath(p, cwd) {
  try {
    let s = unspell(String(p).trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\').toLowerCase())
    if (!s) return null
    s = win32.isAbsolute(s) ? s : cwd ? win32.resolve(cwd, s) : ''
    if (!s) return null
    s = win32.normalize(s)
    let base = s
    const rest = []
    while (!existsSync(base)) {
      const up = win32.dirname(base)
      if (up === base) return normPath(s)
      rest.unshift(win32.basename(base))
      base = up
    }
    return normPath(win32.join(realpathSync.native(base), ...rest))
  } catch {
    return null
  }
}

/** null when the action may run; otherwise the read-only rule that refuses it. */
export function refusedRule(tool, input, rules = [], cwd = '') {
  const ro = rules.filter((r) => r.kind === 'readonly')
  if (!ro.length) return null
  const blocked = (p) => ro.find((r) => under(p, r.dir) && !r.except.some((e) => under(p, e)))
  if (FILE_WRITERS.has(tool)) {
    const raw = String(input?.file_path ?? input?.notebook_path ?? '')
    const plain = blocked(normPath(raw))
    if (plain) return plain
    // Also by where the path really lands: \\?\ and share spellings, 8.3 short names and junctions.
    const real = canonPath(raw, cwd)
    if (!real) return null
    return ro.find((r) => (under(real, r.dir) || under(real, canonPath(r.dir, '') ?? r.dir)) && !r.except.some((e) => under(real, e) || under(real, canonPath(e, '') ?? e))) ?? null
  }
  if (SHELL_TOOLS.has(tool)) {
    // Throwing output away (2>&1, >/dev/null, > $null) changes no file.
    const cmd = String(input?.command ?? '').replace(/\d?>\s*(&\d|\/dev\/null\b|\$null\b|nul\b)/gi, ' ')
    const expandedCmd = expandEnv(cmd)
    // Also with doubled separators (JS/JSON escaping) collapsed to one; a leading pair stays a pair so \\host\c$ is still seen.
    const collapse = (f) => f.replace(/(^|[\s"'=(])(\\{2,})|\\{2,}/g, (m, b, lead) => (lead === undefined ? '\\' : b + '\\\\'))
    const flats = [...new Set([flatten(cmd), flatten(expandedCmd), flatten(resolveDots(expandedCmd))].flatMap((f) => [f, collapse(f)]).flatMap((f) => [f, unspell(f)]))]
    const names = (r) => {
      for (const flat of flats) {
        let i = flat.indexOf(r.dir)
        while (i >= 0) {
          const rest = flat.slice(i)
          if (!r.except.some((e) => rest.startsWith(e + '\\') || rest.startsWith(e + '"') || rest.startsWith(e + "'") || rest === e)) return true
          i = flat.indexOf(r.dir, i + 1)
        }
      }
      return false
    }
    // A rule with mentionBlocks refuses any command that names its folder, writing or not: scripts and archives write indirectly.
    for (const r of ro) if (r.mentionBlocks && (names(r) || under(normPath(cwd), r.dir))) return r
    if (!WRITES.test(cmd)) return null
    for (const r of ro) if (names(r)) return r
    // The running folder and every path in the command, resolved left to right; a move that cannot be resolved refuses.
    const walked = walkShell(expandedCmd, cwd, blocked, (p) => ro.find((r) => under(r.dir, p)))
    if (walked === true) return { kind: 'readonly', leads: ro.some((r) => r.leads), reason: 'A target in this command could not be resolved, so it may be the project map or Jarvis\'s data folder; the command', dir: '', except: [] }
    if (walked) return walked
    return blocked(normPath(cwd)) ?? null
  }
  return null
}

/** null when the action may run; otherwise why it is refused outright (a read-only folder). */
export function refused(tool, input, rules = [], cwd = '') {
  return refusedRule(tool, input, rules, cwd)?.reason ?? null
}

/**
 * True for an MCP tool that looks like mail: any word of its server or tool name (split on _ - . and camelCase)
 * starting or ending with "mail", or naming an inbox or a mail protocol, or a server named Outlook. A whole word, so
 * "thumbnail" is not mail. Jarvis's own server is not checked: its `inbox` is the user's messages to Jarvis.
 */
export function mailTool(tool) {
  const name = String(tool ?? '')
  if (!name.startsWith('mcp__') || name.startsWith('mcp__jarvis__')) return false
  const words = (s) =>
    s
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .map((w) => w.toLowerCase())
  const [server, ...rest] = name.slice(5).split('__')
  if (words(server).includes('outlook')) return true
  return words([server, ...rest].join(' ')).some((w) => /^mail|mails?$/.test(w) || /^(inbox(es)?|imap|smtp|pop3|jmap)$/.test(w))
}

const BROWSER_PREFIX = 'mcp__claude-in-chrome__'
/** Browser tools that only look or navigate. Anything not listed here (or in LOOK_ACTIONS) asks. */
const BROWSER_LOOK_TOOLS = new Set([
  'read_page', 'get_page_text', 'find', 'resize_window', 'read_console_messages',
  'tabs_close_mcp', 'tabs_context_mcp', 'list_connected_browsers', 'select_browser', 'switch_browser'
])
/** gif_creator actions that only start, stop or clear a recording. Export and download can write a file or drop one onto a page. */
const GIF_ACTIONS = new Set(['start_recording', 'stop_recording', 'clear'])
/** The only keys that pass: non-printing, they move focus or the view and submit or paste nothing. Lower case, with common aliases. */
const SAFE_KEYS = new Set(['tab', 'escape', 'esc', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'up', 'down', 'left', 'right', 'pageup', 'pagedown', 'home', 'end'])
/** `computer` actions that only look, move or click. Typing, dragging and anything unknown asks. */
const LOOK_ACTIONS = new Set(['screenshot', 'scroll', 'scroll_to', 'zoom', 'left_click', 'right_click', 'double_click', 'triple_click', 'hover', 'wait', 'key'])
/** Clicks and key presses that carry an action_summary, the lead's own words for what the action does on the page. */
const SUMMARISED = new Set(['left_click', 'right_click', 'double_click', 'triple_click', 'key'])
/** An action_summary naming one of these effects, as a whole word in any of its forms, is risky: the user is asked. Whole words, so labels like Orders, Payments and Postings run, though a bare Send, Share, Billing or Log in still asks. The summary is the lead's own words, so no list is complete. */
const RISKY_EFFECT =
  /\b(delet(e|es|ed|ing)|remov(e|es|ed|ing)|submit(s|ted|ting)?|shar(e|es|ed|ing)|invit(e|es|ed|ing)|purchas(e|es|ed|ing)|buy(s|ing)?|bought|pay(s|ing)?|paid|check(s|ing)?[\s-]?out|places? (an |the |my |your |this |that )?(order|bid)|orders? now|pre-?order(s|ed|ing)?|bid(s|ding)?|(make|makes|making) (an |a )?offer|donat(e|es|ed|ing|ion)|add(s|ing)? (it |this )?to (the |your |my )?(cart|basket|bag)|to payment|subscrib(e|es|ed|ing)|unsubscrib(e|es|ed|ing)|upgrad(e|es|ed|ing)|downgrad(e|es|ed|ing)|billing|send(s|ing)?|post(ed|ing)?|posts (a|an|the|this|it|my|your)|publish(es|ed|ing)?|clos(e|es|ed|ing)([\s_-]+[a-z0-9]+){0,12}[\s_-]+(position|order|account|subscription)s?|(exit|exits|exiting|flatten|flattens|flattening)([\s_-]+[a-z0-9]+){0,12}[\s_-]+positions?|sell(s|ing)?|sold|cancel(s|led|ling|ed|ing)?|sign(s|ing)?[\s-]?(in|up)|log(s|ging)?[\s-]?in|regist(er|ers|ered|ering|ration)|password|confirm(s|ed|ing)?|transfer(s|red|ring)?|withdraw(s|n|ing)?|authori[sz](e|es|ed|ing)|trash(es|ed|ing)?|eras(e|es|ed|ing)|revok(e|es|ed|ing)|deactivat(e|es|ed|ing)|uninstall(s|ed|ing)?|(complet|mak)(e|es|ed|ing) (the |a |an |my |your |this )?(payment|purchase|order)|start(s|ed|ing)? (the |a |an |my |your |this )?(free )?(subscription|trial|plan))\b/i

/** True for a single non-printing key, with at most shift held, pressed once. */
function safeKey(input) {
  const repeat = input?.repeat
  if (repeat !== undefined && repeat !== null && !(Number(repeat) <= 1)) return false
  const keys = String(input?.text ?? '').trim().toLowerCase().split(/\s+/)
  if (keys.length !== 1) return false
  const parts = keys[0].split('+')
  const last = parts.pop()
  return SAFE_KEYS.has(last) && parts.every((m) => m === 'shift')
}

/** True for an http(s) URL, a host with no protocol (navigate defaults it to https) or history back / forward. */
function webUrl(url) {
  const u = String(url ?? '').trim()
  if (u === 'back' || u === 'forward') return true
  // Browsers strip tabs and newlines from URLs, so "java\tscript:" is a scheme; never pass control characters or spaces.
  if (/[\s\p{Cc}]/u.test(u)) return false
  // "name:digits" is a host and port only when the name looks like a host; anything else before a colon is a scheme.
  const hostPort = /^(localhost|[\w-]+(\.[\w-]+)+|\d+(\.\d+){3}|\[[0-9a-f:]+\]):\d{1,5}([/?#]|$)/i.test(u)
  const full = /^[a-z][a-z0-9+.-]*:/i.test(u) && !hostPort ? u : 'https://' + u
  try {
    return ['http:', 'https:'].includes(new URL(full).protocol)
  } catch {
    return false
  }
}

/** Why a browser tool call needs the user, or null. It sees the tool and its input, never the page: a click is a click. */
function browserNeedsUser(tool, input) {
  const name = tool.slice(BROWSER_PREFIX.length)
  const typing = 'typing, form input, scripts and uploads are where credentials, messages and payment details go and what leaves this PC'
  if (BROWSER_LOOK_TOOLS.has(name)) return null
  if (name === 'navigate') return webUrl(input?.url) ? null : 'a browser navigation to something that is not an http or https page (javascript:, data:, file:, chrome: and unreadable addresses can run code or reach local files)'
  if (name === 'tabs_create_mcp') return input?.url === undefined || input?.url === null || webUrl(input.url) ? null : 'a new browser tab on something that is not an http or https page (javascript:, data:, file:, chrome: and unreadable addresses can run code or reach local files)'
  if (name === 'gif_creator') return GIF_ACTIONS.has(String(input?.action ?? '')) ? null : 'a browser recording action other than start, stop or clear (exporting or downloading can write a file or drop one onto a page)'
  if (name === 'computer') {
    const action = String(input?.action ?? '')
    if (!LOOK_ACTIONS.has(action)) return `a browser action that types or is not known to be harmless (${typing})`
    if (action === 'key' && !safeKey(input)) return `a browser key press (${String(input?.text ?? '').slice(0, 40) || 'no key'}${input?.repeat > 1 ? ' x' + input.repeat : ''}) that is not a single focus or scroll key: Enter submits forms, shortcuts such as ctrl+v paste, printable keys type`
    if (SUMMARISED.has(action)) {
      const summary = String(input?.action_summary ?? '').trim()
      if (!summary) return `a browser ${action} with no action_summary (set action_summary to a few words saying what the ${action} does on the page and to what, then run it again)`
      if (RISKY_EFFECT.test(summary)) return `a browser ${action} whose action_summary names a risky effect ("${summary.slice(0, 120)}")`
    }
    return null
  }
  if (name === 'browser_batch') {
    // Real shape: { actions: [{ name: 'computer', input: {...} }] }; batches do not nest. Anything else asks.
    if (!Array.isArray(input?.actions) || !input.actions.length) return 'a browser batch Jarvis cannot read'
    for (const item of input.actions) {
      if (typeof item?.name !== 'string' || item.name === 'browser_batch' || typeof item?.input !== 'object' || !item.input) return 'a browser batch Jarvis cannot read'
      const why = browserNeedsUser(BROWSER_PREFIX + item.name, item.input)
      if (why) return why
    }
    return null
  }
  return `a browser action that types or is not known to be harmless (${typing})`
}

const UNREAD_BRANCH = 'the checked-out branch (Jarvis could not read which)'
/** A branch name for a reason: one line, at most 60 characters. */
const branchLabel = (b) => oneLine(b).slice(0, 60)
/** The branch checked out, for wording only: a name when it was read and is not main or master, else undefined.
 * `unread` is true when a branch was looked for and could not be read (or HEAD is detached). */
function headForWording(opts) {
  const b = opts?.branch
  if (typeof b !== 'string') return { name: undefined, unread: false }
  if (opts.branchKnown === false || !b.trim() || b === 'HEAD') return { name: undefined, unread: true }
  return { name: isMainBranch(b) ? undefined : branchLabel(b), unread: false }
}

/** The merge reason with the branch that moves named: only the words differ, never the decision. Today's text stays
 * when the command names main, HEAD is main, or no branch was looked for. */
function mergeReason(reason, bare, opts) {
  if (MERGE_NAMING_MAIN.test(bare)) return reason
  const head = headForWording(opts)
  if (head.unread) return 'merging into ' + UNREAD_BRANCH
  return head.name ? 'merging into ' + head.name : reason
}

/** `git rebase [--onto X] <upstream> <branch>`: the branch named to rebase (it is checked out first, so it is the one
 * that moves), or undefined when the command does not name one or has options whose values could be mistaken for it. */
function rebaseTarget(cmd) {
  const w = String(cmd).trim().split(/\s+/)
  const at = w.findIndex((x) => /^rebase$/i.test(x))
  if (at < 0 || /[;&|`$()<>'"\r\n]/.test(cmd)) return undefined
  const plain = []
  for (let i = at + 1; i < w.length; i++) {
    if (w[i] === '--onto') i++
    else if (/^--onto=/.test(w[i]) || /^(-i|--interactive|--autosquash|--no-autosquash|--autostash|--no-autostash|--keep-base|--root|-q|--quiet|-v|--verbose)$/.test(w[i])) continue
    else if (w[i].startsWith('-')) return undefined
    else plain.push(w[i])
  }
  return plain.length >= 2 ? plain[plain.length - 1] : undefined
}

/** The reason for a command that moves main (or the checked-out main), saying which branch moves when it is not main.
 * Only the words differ from 'moving main without a merge', never the decision. */
function moveReason(cmd, opts) {
  const today = 'moving main without a merge'
  // Asks whatever branch is checked out (a pull, an update-ref, a named main): the branch is not what decided it.
  if (wordsMain(cmd, 0, undefined)) return today
  const target = rebaseTarget(cmd)
  if (target && !isMainRef(target)) return 'rebasing ' + branchLabel(target)
  const verbs = [...new Set(String(cmd).toLowerCase().match(/\b(reset|rebase|cherry-pick)\b/g) ?? [])]
  const head = headForWording(opts)
  if (!head.unread && !head.name) return today
  const where = head.unread ? UNREAD_BRANCH : head.name
  if (verbs.length !== 1) return 'moving ' + where
  return { reset: 'resetting ', rebase: 'rebasing ', 'cherry-pick': 'cherry-picking onto ' }[verbs[0]] + where
}

/** null when the action may run; otherwise why it needs the user. `opts.branch` is the branch checked out where the
 * command runs (when not given, the rules that depend on it are left out). */
export function needsUser(tool, input, extra = [], opts = {}) {
  return needsUserWhy(tool, input, extra, opts)?.reason ?? null
}

/** The matched command text of a rule hit, for a refusal to name. */
function matchedText(re, text) {
  if (typeof re.match === 'function') return re.match(text) ?? ''
  const m = re.exec(text)
  return m ? clip(text, m) : ''
}

// ---- Deleting outside the project ------------------------------------------------------------------------------
const DELETE_OUTSIDE = 'deleting files outside the project'
const DELETE_WORDS = new Set(['rm', 'rmdir', 'unlink', 'del', 'erase', 'rd', 'remove-item', 'ri', 'shred'])
/** A leading plain `cd <absolute path> &&`, as LEADING_CD reads it (a copy: the delete reading does not depend on it). */
const DELETE_LEADING_CD = /^\s*cd\s+((?:[A-Za-z]:\/|\/)[A-Za-z0-9._+@,=:/-]*)\s*&&/
/** Commands whose quoted arguments are text to print or match, never shell text to run (awk only without RUNS_IN_AWK). */
const DATA_READERS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'awk', 'gawk'])
/** Shell keywords that start a command inside a loop or a condition. */
const LOOP_WORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{'])
/** An awk script that runs a command: system(), a pipe from or into a command. */
const RUNS_IN_AWK = /\bsystem\s*\(|\|\s*getline|\bprintf?\b[^;}]*\|/
/** The only command words the lenient reading of printed text lets through (see printedTextStaysData). */
const LENIENT_WORDS = new Set(['echo', 'printf', 'git', 'grep', 'egrep', 'fgrep', 'head', 'tail', 'wc', 'tr', 'awk', 'gawk', 'for', 'do', 'done'])
/** The only commands that may read another command's printed text on a pipe. */
const LENIENT_PIPE = new Set(['grep', 'egrep', 'fgrep', 'head', 'tail', 'wc', 'tr'])
/** The only git subcommands, and the only options after them, the lenient reading lets through. */
const LENIENT_GIT_SUBS = new Set(['rev-list', 'rev-parse', 'ls-tree', 'log', 'show', 'status', 'remote', 'symbolic-ref', 'hash-object', 'grep'])
const LENIENT_GIT_OPTIONS = /^(?:--count|--max-count=\d+|--oneline|-r|--name-only|--short|--quiet|-q|--abbrev-ref|--verify|--all|--symbolic-full-name|--stat|--name-status|--no-commit-header|-i|-E|-c|-n|-l|-\d+|--)$/
const LENIENT_PATH = /^[A-Za-z0-9._+@,=:/-]+$/
/** A `git -C` folder: literal characters, with a `$NAME` or `${NAME}` allowed after the first character. */
const LENIENT_GIT_DIR = /^(?!\$)[A-Za-z0-9._+@,=:/-]+(?:\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})[A-Za-z0-9._+@,=:/-]*)*$/
const LENIENT_FAIL = Symbol('lenient')

/** Splits shell text into commands (words with their quotes known, separators, nesting) for the lenient reading. Throws
 * LENIENT_FAIL on anything it does not read: a backtick, a backslash outside quotes, a subshell, a redirect other than
 * `2>&1` and `2>/dev/null`, `<`, `|&`, `&>`. A `$(` is read as nested commands, also inside double quotes. */
function lenientCommands(text) {
  const cmds = []
  let i = 0
  const fail = () => {
    throw LENIENT_FAIL
  }
  const parse = (depth) => {
    let words = []
    let cur = null
    let before = depth ? '$(' : ''
    const endCmd = (sep) => {
      if (cur) words.push(cur)
      cur = null
      if (words.length) cmds.push({ words, before, after: sep, depth })
      words = []
      before = sep
    }
    while (i < text.length) {
      const c = text[i]
      if (/\s/.test(c) && c !== '\n') {
        if (cur) words.push(cur)
        cur = null
        i++
      } else if (c === '\n' || c === ';') {
        endCmd(';')
        i++
      } else if (c === '|') {
        if (text[i + 1] === '&') fail()
        const sep = text[i + 1] === '|' ? '||' : '|'
        endCmd(sep)
        i += sep.length
      } else if (c === '&') {
        if (text[i + 1] === '>') fail()
        const sep = text[i + 1] === '&' ? '&&' : '&'
        endCmd(sep)
        i += sep.length
      } else if (c === '>' || c === '<') {
        const m = c === '>' && cur && cur.raw === '2' ? /^>(?:&1|\/dev\/null)(?=[\s;&|)]|$)/.exec(text.slice(i)) : null
        if (!m) fail()
        cur = null
        i += m[0].length
      } else if (c === ')') {
        if (!depth) fail()
        endCmd(')')
        i++
        return
      } else if (c === '(' || c === '`' || c === '\\') {
        fail()
      } else {
        // `plain`: the word without single-quoted text and without nested substitutions; `unq`: only its unquoted characters.
        cur ??= { raw: '', val: '', plain: '', unq: '', quoted: false, sub: false, hasSub: false }
        const start = i
        if (c === "'") {
          const j = text.indexOf("'", i + 1)
          if (j < 0) fail()
          cur.val += text.slice(i + 1, j)
          cur.quoted = true
          i = j + 1
        } else if (c === '"') {
          i++
          for (;;) {
            if (i >= text.length) fail()
            const ch = text[i]
            if (ch === '"') {
              i++
              break
            }
            if (ch === '`') fail()
            if (ch === '\\') {
              cur.val += text.slice(i, i + 2)
              cur.plain += text.slice(i, i + 2)
              i += 2
            } else if (ch === '$' && text[i + 1] === '(') {
              const s = i
              i += 2
              parse(depth + 1)
              cur.val += text.slice(s, i)
              cur.hasSub = true
            } else {
              cur.val += ch
              cur.plain += ch
              i++
            }
          }
          cur.quoted = true
        } else if (c === '$' && text[i + 1] === '(') {
          i += 2
          parse(depth + 1)
          cur.val += text.slice(start, i)
          cur.sub = true
          cur.hasSub = true
        } else {
          cur.val += c
          cur.plain += c
          cur.unq += c
          i++
        }
        cur.raw += text.slice(start, i)
      }
    }
    if (depth) fail()
    endCmd(';')
  }
  parse(0)
  return cmds
}

/** True when every command is one of the few shapes the lenient reading knows (see printedTextStaysData). */
function lenientShapesOk(cmds) {
  // The only variables are the `for NAME in` ones, whose values are literal words.
  const loopVars = new Set()
  for (const cmd of cmds) {
    const at = cmd.words.findIndex((x) => x.raw !== 'do')
    if (at >= 0 && cmd.words[at].raw === 'for' && cmd.words[at + 1]) loopVars.add(cmd.words[at + 1].raw)
  }
  for (const cmd of cmds) {
    for (const x of cmd.words) {
      // Any `$` (not in single quotes, not a parsed substitution) is `$NAME` or `${NAME}` of a loop variable.
      for (const m of x.plain.matchAll(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)|(?=[{0-9@*?$!#-]))/g)) if (!loopVars.has(m[1] ?? m[2])) return false
      // Brace and glob expansion.
      if (/[{}*?[]/.test(x.unq.replace(/\$\{[A-Za-z_]\w*\}/g, ''))) return false
    }
  }
  for (const [n, cmd] of cmds.entries()) {
    const w = cmd.words.slice()
    if (w[0].raw === 'cd') {
      // Only a leading `cd <literal path> &&`.
      if (n === 0 && cmd.depth === 0 && cmd.after === '&&' && w.length === 2 && LENIENT_PATH.test(w[1].raw)) continue
      return false
    }
    while (w.length && w[0].raw === 'do') w.shift()
    if (!w.length) continue
    const name = w[0].raw
    if (!LENIENT_WORDS.has(name)) return false
    if (cmd.before === '|' && !LENIENT_PIPE.has(name)) return false
    if (name === 'done') {
      if (w.length !== 1) return false
    } else if (name === 'for') {
      // `for NAME in word...` with literal words only.
      if (w.length < 3 || !/^[a-z][a-z0-9_]*$/.test(w[1].raw) || w[2].raw !== 'in') return false
      if (!w.slice(3).every((x) => /^[A-Za-z0-9._/-]+$/.test(x.raw) && !x.raw.startsWith('-'))) return false
    } else if (name === 'printf') {
      if (w.some((x) => x.val.startsWith('-v'))) return false
    } else if (name === 'git') {
      // No substitution in any git word; a `$` in an option word ends it (a loop variable only in a value or a folder).
      if (w.some((x) => x.hasSub)) return false
      let k = 1
      if (w[k]?.raw === '-C') {
        if (!w[k + 1] || !LENIENT_GIT_DIR.test(w[k + 1].val) || w[k + 1].val.startsWith('-')) return false
        k += 2
      }
      if (!w[k] || !LENIENT_GIT_SUBS.has(w[k].raw)) return false
      for (const a of w.slice(k + 1)) {
        if (a.val.startsWith('$')) return false
        if (a.val.startsWith('-') && (a.val.includes('$') || !LENIENT_GIT_OPTIONS.test(a.val))) return false
      }
    }
  }
  return true
}
/** Words that can run text as a command, or hand it to something that does. Any of them anywhere ends the lenient reading. */
const RUNNER_WORDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'xargs', 'eval', 'source', 'exec', '-exec', '-execdir', '-ok', 'python', 'python3', 'py', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'parallel', 'ssh', 'watch', 'timeout', 'env', 'sudo', 'wsl', 'start', 'busybox', 'system', 'getline', 'iex', 'invoke-expression', 'tee'])

/** True only for a short stated list of shapes, so printed text in the command can only reach the screen or a reader.
 * Every command word (also inside `$(`) is one of LENIENT_WORDS (git only with `-C <path>`, a LENIENT_GIT_SUBS
 * subcommand and LENIENT_GIT_OPTIONS options; `cd` only as a leading `cd <literal path> &&`); pipes lead only into
 * LENIENT_PIPE; the only redirects are `2>&1` and `2>/dev/null`; no assignment, backtick, backslash outside quotes,
 * `while`, `until`, `read`, `test`, `[`, arithmetic or subscript. Anything else says no, and a false no only asks more. */
function printedTextStaysData(cmd) {
  const text = String(cmd)
  // A heredoc or a comment can hide a quote; `$'` hides one too; rg's --pre runs a command on each file.
  if (/<<|(^|[\s;&|()])#/.test(text)) return false
  if (/alias\.|GIT_CONFIG|\$'|--pre|`/i.test(text) || text.split(/[\s;&|()<>"'`$={}]+/).some((t) => RUNNER_WORDS.has(baseName(t)))) return false
  // Arithmetic and subscripts run a command named in data: `$[`, `((`, `[[`, `${` other than `${NAME}`, `NAME[`, `=(`.
  if (/\$\[|\(\(|\[\[|=\(|[A-Za-z_]\[|\$\{(?![A-Za-z_]\w*\})/.test(text)) return false
  try {
    return lenientShapesOk(lenientCommands(text))
  } catch (e) {
    if (e === LENIENT_FAIL) return false
    throw e
  }
}
/** Words that change the folder later commands run in, or can run text that does (eval). */
const MOVE_WORDS = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'push-location', 'sl', 'eval'])

/** A path (lower-case, backslash, absolute) by what is on the disk: the real path of its nearest existing folder, with
 * the rest of the spelling after it. The spelling itself when nothing on the way can be read. */
function realOf(p) {
  const rest = []
  let cur = p
  for (;;) {
    try {
      return win32.join(realpathSync.native(cur), ...rest.reverse()).toLowerCase().replace(/\\+$/, '')
    } catch {
      const parent = win32.dirname(cur)
      if (parent === cur) return p
      rest.push(win32.basename(cur))
      cur = parent
    }
  }
}
const SLASH_OPTION_WORDS = new Set(['del', 'erase', 'rd', 'rmdir'])
const PS_VALUE_OPTIONS = new Set(['-include', '-exclude', '-filter', '-credential', '-stream'])
const WRAPPER_WORDS = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec', 'xargs', 'nice', 'builtin'])
const NEVER_LITERAL = /[$`~%^{}]/
const GLOB_CHARS = /[*?[\]]/
const GIT_FOLDER_ENV = /GIT_(WORK_TREE|DIR|CONFIG)/i
// A sed script that holds only digits, `,`, `;`, `$` (last line), `!`, variable names and the p, d and q commands.
const SED_LINE_SCRIPT = /^(?:\$\w+|\$\{\w+\}|[0-9,;pdq$!\s])+$/

const AWK_WORDS = new Set(['awk', 'gawk', 'mawk', 'nawk'])
// Anything in an awk program that can run a command, write a file, read from a command or file, or load more code. A `>`
// is allowed only as `>=`; a `|` never.
const AWK_UNSAFE = /system\s*\(|\||>(?!=)|getline|`|@|\bclose\s*\(|fflush|\/dev\/|ENVIRON|PROCINFO/i
/** The program of an awk command (words w): { program } when its options are only -F and -v with plain values and the
 * program cannot run, write or load anything; { program: null } otherwise (including -f, which loads a program file). */
function awkProgram(w) {
  const args = w.slice(1)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') return finishAwk(args[i + 1])
    if (a === '-F') i++
    else if (/^-F./.test(a)) continue
    else if (a === '-v') {
      if (!/^[A-Za-z_]\w*=/.test(args[++i] ?? '')) return { program: null }
    } else if (/^-v[A-Za-z_]\w*=/.test(a)) continue
    else if (a.startsWith('-') && a.length > 1) return { program: null }
    else return finishAwk(a)
  }
  return { program: null }
}
const finishAwk = (p) => (typeof p === 'string' && !AWK_UNSAFE.test(p) ? { program: p } : { program: null })

/** For `cat >> <file>.md <<'TAG'` with nothing else, appending a note to a markdown file inside the project (not under .git,
 * .claude or hooks), the command without its heredoc body; else null. The quoted tag means the body is never expanded, and
 * a .md file is not run, so the body is text only. Everything else (`>`, an unquoted tag, a second command, any other
 * target) is read as before, body included. */
function noteAppendHead(cmd, opts) {
  const m = /^cat >> ([A-Za-z0-9_][A-Za-z0-9_./-]*\.md) <<'(\w+)'\n/.exec(cmd)
  if (!m || !opts?.project) return null
  const rel = m[1]
  const parts = rel.split('/')
  if (parts.includes('..') || parts.some((p) => !p || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) return null
  const segs = scanShell(cmd)
  if (!segs || segs.length !== 1 || !segs[0].heredoc || segs[0].words.length !== 3 || segs[0].words[2].raw !== rel) return null
  const project = winPath(opts.project, '')
  const base = winPath(opts.cwd, '') ?? project
  const target = project && base ? winPath(rel, base) : null
  if (!target) return null
  const realProject = realOf(project)
  const real = realOf(target)
  if (!under(real, realProject)) return null
  // Below the project, minus a lead's own worktree folder, no part of the path may be a folder that holds tooling.
  const below = real.slice(realProject.length + 1).replace(/^\.claude\\worktrees\\[^\\]+\\?/, '').split('\\')
  const FORBIDDEN = new Set(['.git', '.claude', 'hooks'])
  if (below.some((p) => FORBIDDEN.has(p)) || parts.some((p) => FORBIDDEN.has(p.toLowerCase()))) return null
  return `cat >> ${rel}`
}

/** A path as one lower-case, backslash, absolute spelling (/c/x is c:\x), resolved against `base` when relative.
 * null when it cannot be told: a path rooted on no drive (the shell's own root), a drive-relative path, no base. */
function winPath(p, base) {
  let s = String(p ?? '').replace(/\//g, '\\')
  if (!s) return null
  const d = /^\\([A-Za-z])(?=\\|$)/.exec(s)
  if (d) s = d[1] + ':' + s.slice(2)
  else if (/^\\/.test(s)) return null
  if (/^[A-Za-z]:(?!\\)/.test(s)) return null
  if (!/^[A-Za-z]:/.test(s)) {
    if (!base) return null
    s = base + '\\' + s
  }
  return win32.resolve(s).toLowerCase().replace(/\\+$/, '')
}

/** Folders under the temp folder where the session keeps scratchpads: as spelled, and as the disk spells them. */
function claudeTmpRoots() {
  const roots = [join(tmpdir(), 'claude')]
  try {
    roots.push(realpathSync.native(roots[0]))
  } catch {
    // not there yet: the first spelling only
  }
  return roots.map((r) => winPath(r, '')).filter(Boolean)
}

/** Where a normalised path sits in the lead's own folders, by its spelling: { root, segs } with segs the path below the
 * root (worktree: [id, ...]; scratchpad: [any, session, 'scratchpad', ...]), or null. Never the folders above them. */
function ownPlace(p, opts) {
  const project = winPath(opts?.project, '')
  if (project) {
    const root = project + '\\.claude\\worktrees'
    if (p.startsWith(root + '\\')) return { kind: 'worktree', root: join(String(opts.project), '.claude', 'worktrees'), lexical: root, segs: p.slice(root.length + 1).split('\\') }
  }
  const sid = String(opts?.sessionId ?? '').toLowerCase()
  if (/^[\w-]+$/.test(sid)) {
    for (const root of claudeTmpRoots()) {
      if (!p.startsWith(root + '\\')) continue
      const segs = p.slice(root.length + 1).split('\\')
      if (segs.length >= 3 && segs[1] === sid && segs[2] === 'scratchpad') return { kind: 'scratch', root: join(tmpdir(), 'claude'), lexical: root, segs }
    }
  }
  return null
}

/** True when the shell text may delete a file outside the project and the lead's own folders (see ownPlace). A target
 * that cannot be read as a plain literal asks, except a relative name with only * or ? in it, inside the project.
 * Relative names are read against the folder the command takes effect in: a leading plain `cd <abs> &&`, else the
 * event's folder; any other cd makes a relative name unreadable. Python and node remove calls are not looked at. */
function deleteOutside(cmd, opts = {}) {
  const project = winPath(opts.project, '')
  const realProject = project === null ? null : realOf(project)
  // By the real path: a link on the way to a target leads out of the project however the target is spelled.
  const inside = (p) => {
    if (p === null) return false
    const real = realOf(p)
    return (realProject !== null && under(real, realProject)) || ownPlace(real, opts) !== null
  }
  // Printed text can be read leniently only when nothing in the whole command could run it.
  const dataStays = printedTextStaysData(cmd)
  // `rescan`: the text is an argument word of a DATA_READERS command (an echo string, a grep or awk script) read again as
  // shell text to catch a delete hidden in it. Its words are data, so a `$` in a word there is no command name built at
  // run time. `inSub`: the text sits in a substitution, whose output may become any command's words: never lenient.
  const scan = (text, depth, base, movedBefore, rescan = false, inSub = false) => {
    if (depth > MAX_DEPTH) return true
    const lead = DELETE_LEADING_CD.exec(text)
    if (lead) {
      base = winPath(lead[1], '')
      text = text.slice(lead[0].length)
    }
    // A delete call the word reading below does not see.
    if (/\bDelete\s*\(/i.test(text)) return true
    const plain = shellWords(text)
    const read = shellWords(text, true)
    const seen = new Set()
    const commands = [...plain.commands, ...read.commands].filter((w) => !seen.has(JSON.stringify(w)) && seen.add(JSON.stringify(w)))
    // Any word that can change folder, anywhere in the command, makes a relative name unreadable.
    const moved = movedBefore || commands.some((w) => w.some((x) => x.split(/[\s;&|()<>"']+/).some((t) => MOVE_WORDS.has(baseName(t)))))
    for (const sub of new Set([...plain.subs, ...read.subs])) if (scan(sub, depth + 1, base, moved, false, true)) return true
    const bad = (t) => {
      if (!t || NEVER_LITERAL.test(t)) return true
      const relative = !/^([A-Za-z]:|[\\/])/.test(t)
      const up = t.split(/[\\/]/).includes('..')
      if (relative && moved) return true
      // No folder known at all (no event folder): a plain relative name is read as inside the project.
      if (relative && !base) return up
      if (GLOB_CHARS.test(t) && (!relative || up)) return true
      return !inside(winPath(t, base))
    }
    for (const w of commands) {
      // A word that is a substitution is scanned once already, through the subs.
      // A sed script of only line numbers, variables and the print, delete and quit commands is data, not shell text.
      const sed = baseName(w[0]) === 'sed'
      const first = w.find((x) => !ASSIGNMENT.test(x) && !LOOP_WORDS.has(x))
      const firstName = first === undefined ? '' : baseName(first)
      // awk can run its text: system(), getline from a command, print into one. Whatever it is handed, that asks.
      if (AWK_WORDS.has(firstName) && w.some((x) => RUNS_IN_AWK.test(x))) return true
      // An awk program that only prints (see awkProgram) is data; one that can run, write or load anything asks.
      const awk = AWK_WORDS.has(firstName) ? awkProgram(w.slice(w.indexOf(first))) : null
      if (awk && !awk.program) return true
      const data = dataStays && !inSub && DATA_READERS.has(firstName)
      for (const x of w) if (x !== text && !/^(\$\(|`)/.test(x) && /[\s;&|\n]/.test(x) && !(sed && SED_LINE_SCRIPT.test(x)) && !(awk && x === awk.program) && scan(x, depth + 1, base, moved, data, inSub)) return true
      // A delete word is only read at the head of its command: behind a wrapper, an option or an assignment it asks.
      const headName = baseName(w[0])
      if (!DELETE_WORDS.has(headName) && headName !== 'git') {
        if (w.some((x) => x.split(/[\s;&|()<>"']+/).some((t) => DELETE_WORDS.has(baseName(t)) || t.toLowerCase() === '-delete'))) return true
      }
      if (headName !== 'git' && w.some((x) => baseName(x) === 'git') && w.some((x) => x.toLowerCase() === 'clean')) return true
      let k = w.findIndex((x) => !ASSIGNMENT.test(x))
      while (k >= 0 && k < w.length && WRAPPER_WORDS.has(baseName(w[k]))) {
        k++
        while (k < w.length && w[k].startsWith('-')) k++
      }
      if (k < 0 || k >= w.length) continue
      // A command word built at run time (a variable, a substitution) could be any delete.
      if (!rescan && /[$`]/.test(w[k])) return true
      const name = baseName(w[k])
      let args = w.slice(k + 1)
      if (name === 'robocopy') {
        if (!args.some((a) => /^\/(mir|purge)$/i.test(a))) continue
        const targets = args.filter((a) => !/^\/[A-Za-z]/.test(a))
        if (!targets.length || targets.some(bad)) return true
        continue
      }
      const at = ['npx', 'pnpx', 'bunx', 'pnpm', 'yarn', 'npm'].includes(name) ? args.findIndex((a) => baseName(a) === 'rimraf') : -1
      if (name === 'rimraf' || at >= 0) {
        const targets = args.slice(at + 1).filter((a) => !a.startsWith('-'))
        if (!targets.length || targets.some(bad)) return true
        continue
      }
      if (name === 'git') {
        const clean = args.findIndex((a) => a.toLowerCase() === 'clean')
        if (clean < 0) continue
        // Anything that can change which folder git cleans: a cd, an environment setting, an option before `clean`.
        if (moved || GIT_FOLDER_ENV.test(text) || args.slice(0, clean).some((a) => a.startsWith('-'))) return true
        args = args.slice(clean + 1)
        const targets = []
        let skip = false
        for (const a of args) {
          if (skip) skip = false
          else if (a === '-e' || a === '--exclude') skip = true
          else if (!a.startsWith('-')) targets.push(a)
        }
        if (!targets.length ? !inside(base) : targets.some(bad)) return true
        continue
      }
      if (!DELETE_WORDS.has(name)) continue
      const ps = name === 'remove-item' || name === 'ri'
      const targets = []
      let literal = false
      for (let n = 0; n < args.length; n++) {
        const a = args[n]
        const lower = a.toLowerCase()
        if (!literal && a === '--') literal = true
        else if (!literal && ps && /^-(literal)?path:/.test(lower)) targets.push(a.slice(a.indexOf(':') + 1))
        else if (!literal && ps && /^-(literal)?path$|^-lp$/.test(lower)) targets.push(args[++n] ?? '')
        else if (!literal && ps && PS_VALUE_OPTIONS.has(lower)) n++
        else if (!literal && a.startsWith('-') && a.length > 1) continue
        else if (!literal && SLASH_OPTION_WORDS.has(name) && /^\/[A-Za-z]$/.test(a)) continue
        else targets.push(a)
      }
      if (!targets.length || targets.some(bad) || (ps && targets.some((t) => t.includes(',')))) return true
    }
    return false
  }
  return scan(cmd, 0, winPath(opts.cwd, ''), false)
}

const WALK_CAP = 20000
const RECURSIVE_DELETE = 'deleting files recursively'

/** Git settings that cannot make git run anything. Every other key (filter.*, include.*, core.sshcommand...) asks.
 * hooksPath, fsmonitor and untrackedCache are listed because worktreeClean overrides them with -c (a repo using
 * .githooks sets hooksPath). */
const HARMLESS_GIT_KEY = new RegExp('^(?:' + [
  'core\\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|longpaths|hookspath|fsmonitor|untrackedcache)',
  'extensions\\.(?:worktreeconfig|objectformat)',
  'remote\\..+\\.(?:url|fetch|pushurl)',
  'branch\\..+\\.(?:remote|merge|rebase)',
  'user\\.(?:name|email)',
].join('|') + ')$', 'i')

/** Whether a lead's worktree has nothing at risk, checked without trusting anything the lead controls in it: its .git must
 * be a plain file with one `gitdir:` line naming <project>\.git\worktrees\<name> (real path, no link on the way), the
 * project's .git a real folder, and every git setting git would read a harmless one. Then git status runs with
 * no system or global config, no GIT_* variables, no hooks and no fsmonitor. Any doubt or error says no. */
function worktreeClean(wt, name) {
  try {
    return worktreeLinkOk(wt, name) && hardenedGitRun(wt, ['--ignored']) !== null
  } catch {
    return false
  }
}

/** The link part of worktreeClean: the worktree's .git file names <project>\.git\worktrees\<name> for real. Throws on error. */
function worktreeLinkOk(wt, name) {
  const project = dirname(dirname(dirname(wt)))
  if (!lstatSync(join(project, '.git')).isDirectory()) return false
  const st = lstatSync(join(wt, '.git'))
  if (!st.isFile() || st.isSymbolicLink()) return false
  const m = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(join(wt, '.git'), 'utf8'))
  if (!m) return false
  const expected = join(realpathSync.native(project), '.git', 'worktrees', name)
  const linked = realpathSync.native(resolve(wt, m[1].trim()))
  // The expected folder must itself be real (no link on the way) and be what the file names.
  return realpathSync.native(expected).toLowerCase() === expected.toLowerCase() && linked.toLowerCase() === expected.toLowerCase()
}

/** Runs git in `dir` the hardened way (no system or global config, no GIT_* variables, no hooks, no fsmonitor), first
 * checking every git setting git would read is a harmless one and the index holds no gitlink. Returns the `run`
 * function (args -> stdout) when the tree is clean (`git status --porcelain --ignore-submodules=all` plus
 * `statusExtra` prints nothing), else null. Throws on any git error, which callers treat as no. */
function hardenedGitRun(wt, statusExtra = []) {
  const run = hardenedGit(wt)
  if (run === null) return null
  return run(['status', '--porcelain', ...statusExtra, '--ignore-submodules=all']).length === 0 ? run : null
}

/** The config and gitlink checks of hardenedGitRun, without the clean-status requirement: the hardened `run` function
 * (args -> stdout), or null when a git setting is not a harmless one or the index holds a gitlink. Throws on git errors. */
function hardenedGit(wt) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v
  // No global config: git fails on the null device as a config file on Windows, so a path that does not exist (and
  // cannot be guessed) is named instead; git skips a missing file.
  const noGlobal = join(tmpdir(), 'jarvis-no-git-config-' + randomBytes(8).toString('hex'))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noGlobal, GIT_TERMINAL_PROMPT: '0' })
  const safe = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`, '-c', 'core.untrackedCache=false']
  const run = (args) => execFileSync('git', ['-C', wt, ...safe, ...args], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env })

  for (const line of run(['config', '--list', '--show-scope', '--name-only']).split(/\r?\n/)) {
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab < 0) return null
    if (line.slice(0, tab) === 'command') continue
    if (!HARMLESS_GIT_KEY.test(line.slice(tab + 1))) return null
  }
  // A submodule (gitlink) has its own config, which git status would read and act on (a clean filter runs code), so
  // any gitlink in the index asks; reading the index runs nothing. Status is also kept out of submodules.
  if (/^160000 /m.test(run(['ls-files', '--stage']))) return null
  return run
}

const LOCAL_MERGE_OPTIONS = {
  merge: new Set(['--no-ff', '--ff', '--ff-only', '--no-edit', '--abort', '--continue']),
  'cherry-pick': new Set(['-x', '--no-edit', '--abort', '--continue', '--skip'])
}
const LOCAL_MERGE_CONTROL = new Set(['--abort', '--continue', '--skip'])

/** True when the whole command is one plain `git merge` or `git cherry-pick` between the project's own local branches,
 * run with a known non-main branch checked out in the project root or one of its worktrees, with a clean tree (see
 * hardenedGitRun). Only the merge and moving-main rules use this, and only to stay quiet. Any doubt says no. */
function localMergeOk(tool, cmd, opts) {
  if (!SHELL_TOOLS.has(tool) || opts?.branchKnown !== true || typeof opts.branch !== 'string' || isMainBranch(opts.branch)) return false
  try {
    const t = String(cmd).trim()
    if (/[;&|`$(){}<>'"\r\n]/.test(t) || MAY_MOVE_FOLDER.test(t)) return false
    const [git, sub, ...args] = t.split(/\s+/)
    const allowed = LOCAL_MERGE_OPTIONS[sub]
    if (git !== 'git' || !allowed) return false
    const sources = []
    let control = false
    for (const a of args) {
      if (a.startsWith('-')) {
        if (!allowed.has(a)) return false
        if (LOCAL_MERGE_CONTROL.has(a)) control = true
      } else sources.push(a)
    }
    if (control ? sources.length > 0 : sources.length === 0) return false
    const cwd = resolve(String(opts.cwd ?? ''))
    const project = resolve(String(opts.project ?? ''))
    if (!opts.cwd || !opts.project) return false
    const same = (a, b) => a.toLowerCase() === b.toLowerCase()
    let run
    if (same(cwd, project)) {
      if (!lstatSync(join(project, '.git')).isDirectory()) return false
      if (!same(realpathSync.native(cwd), realpathSync.native(project))) return false
      run = hardenedGitRun(cwd)
    } else {
      const name = win32.basename(cwd)
      if (!same(resolve(project, '.claude', 'worktrees', name), cwd)) return false
      if (!worktreeLinkOk(cwd, name)) return false
      run = hardenedGitRun(cwd)
    }
    if (!run) return false
    for (const o of sources) {
      if (/^[0-9a-f]{7,40}$/i.test(o)) {
        if (!run(['rev-parse', '--verify', '--quiet', o + '^{commit}']).trim()) return false
      } else {
        if (!/^[A-Za-z0-9._/-]+$/.test(o) || o.includes('..') || o.startsWith('-') || o.endsWith('/')) return false
        if (!run(['rev-parse', '--verify', '--quiet', 'refs/heads/' + o]).trim()) return false
      }
    }
    return true
  } catch {
    return false
  }
}

/** The remotes of the repo `run` reads, and the branch each remote's HEAD names (lower case). A remote with no
 * `refs/remotes/<remote>/HEAD` (never cloned), an odd remote name or an odd HEAD throws: the callers treat that as ask. */
function remoteDefaults(run) {
  const remotes = run(['remote']).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  const defaults = []
  for (const r of remotes) {
    if (!/^[A-Za-z0-9._-]+$/.test(r)) throw new Error('remote name')
    const head = run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/' + r + '/HEAD']).trim()
    if (!head.startsWith(r + '/') || head.length === r.length + 1) throw new Error('remote head')
    defaults.push(head.slice(r.length + 1).toLowerCase())
  }
  return { remotes, defaults }
}

/** True when a plain `git rebase` or `git reset` runs with a known branch checked out that is a remote's default other
 * than main or master (those the rules already cover). The branch and folder are read as readBranch read them (one plain
 * git call, `-C` honoured). Without a folder in opts nothing is read, so no rule. Any doubt (config, no remote HEAD) says yes. */
function onRemoteDefault(cmd, opts) {
  try {
    if (opts?.branchKnown !== true || typeof opts.branch !== 'string' || isMainBranch(opts.branch) || !opts.cwd) return false
    if (!/\b(rebase|reset)\b/i.test(cmd)) return false
    const m = /^git(?:\s+-C\s+([^\s-][^\s]*|-[^\s]+))?\s+[A-Za-z]/.exec(String(cmd).trim())
    const dir = m?.[1] ? resolve(String(opts.cwd), m[1]) : String(opts.cwd)
    const run = hardenedGit(dir)
    if (run === null) return true
    const branch = opts.branch.toLowerCase()
    for (const r of run(['remote']).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
      if (!/^[A-Za-z0-9._-]+$/.test(r)) return true
      let head
      try {
        head = run(['symbolic-ref', '--quiet', '--short', 'refs/remotes/' + r + '/HEAD']).trim()
      } catch (e) {
        if (e?.status !== 1) return true
        // No HEAD ref on this remote (never cloned): the branch counts only when the remote holds a branch of that name.
        try {
          run(['rev-parse', '--verify', '--quiet', 'refs/remotes/' + r + '/' + opts.branch])
          return true
        } catch (e2) {
          if (e2?.status === 1) continue
          return true
        }
      }
      if (!head.startsWith(r + '/') || head.length === r.length + 1) return true
      if (head.slice(r.length + 1).toLowerCase() === branch) return true
    }
    return false
  } catch {
    return true
  }
}

const UPDATE_REFS_REASON = 'rebasing with rebase.updateRefs on, which can move main or master (add --no-update-refs to the command to say it does not)'
/** A word git reads as --update-refs: the full name, any prefix of it git would expand (parse-options takes those), or a
 * value form. Only the full `--no-update-refs` is taken as the lead's fix. */
const updateRefsWord = (w) => (w.length >= 3 && '--update-refs'.startsWith(w)) || w.startsWith('--update-refs=')
/** Text that may change where git finds its config before the rebase runs: an assignment (HOME, XDG_CONFIG_HOME, any
 * GIT_ variable), or a word that sets, exports or loads variables. */
const MAY_CHANGE_GIT_ENV = /(^|[\s;&|(`{"'])([A-Za-z_][A-Za-z0-9_]*\+?=|(export|unset|declare|typeset|local|readonly|env|source|set|\.)(\s|$))/
/** Everyday git built-ins: never an alias, so no alias is read for them. A name not listed only costs one config read. */
const GIT_BUILTINS = new Set(('add am apply archive bisect blame branch bundle cat-file check-ignore checkout cherry cherry-pick clean ' +
  'clone commit commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fetch for-each-ref ' +
  'format-patch fsck gc grep hash-object help init log ls-files ls-remote ls-tree maintenance merge merge-base mergetool mv ' +
  'name-rev notes prune push range-diff read-tree reflog remote repack replace reset restore revert rev-list rev-parse rm ' +
  'shortlog show show-branch show-ref sparse-checkout stash status submodule switch symbolic-ref tag update-index ' +
  'update-ref var verify-commit verify-tag version whatchanged worktree write-tree').split(' '))

/** Every `git rebase` and `git pull` (pull.rebase can make it a rebase) in a shell text, as { dirs, configs, args, pull }
 * from that git command's own words; 'unsure' when a git subcommand is not a plain name or the nesting is too deep.
 * Read as wordsMain reads: both shell readings, substitutions and a wrapper's quoted command, while a git command's own
 * words (a commit message) are data. */
function gitRebases(text, depth = 0, out = [], seen = new Set()) {
  if (depth > MAX_DEPTH) return 'unsure'
  const plain = shellWords(text)
  const read = shellWords(text, true)
  for (const sub of new Set([...plain.subs, ...read.subs])) if (gitRebases(sub, depth + 1, out, seen) === 'unsure') return 'unsure'
  for (const w of [...plain.commands, ...read.commands]) {
    for (let i = 0; i < w.length; i++) {
      if (baseName(w[i]) !== 'git') continue
      const dirs = []
      const configs = []
      let j = i + 1
      while (j < w.length && w[j].startsWith('-')) {
        if (w[j] === '-C') dirs.push(w[j + 1] ?? '')
        if (w[j] === '-c') configs.push(w[j + 1] ?? '')
        j += GIT_OPTION_WITH_VALUE.has(w[j]) ? 2 : 1
      }
      if (j >= w.length) continue
      // A capital letter: git matches built-ins case-sensitively, so `git Status` may be the alias.status a built-in hides.
      if (NOT_A_PLAIN_NAME.test(w[j]) || /[A-Z]/.test(w[j]) || configs.some((c) => /^\s*alias\./i.test(c))) return 'unsure'
      const sub = w[j].replace(/\.exe$/, '')
      // git never lets an alias shadow a built-in, so only another name can be an alias that rebases.
      const alias = sub !== 'rebase' && sub !== 'pull' && !GIT_BUILTINS.has(sub) ? sub : undefined
      if (sub !== 'rebase' && sub !== 'pull' && !alias) continue
      const found = { dirs, configs, args: w.slice(j + 1), pull: sub === 'pull', alias }
      const key = JSON.stringify(found)
      if (!seen.has(key)) {
        seen.add(key)
        out.push(found)
      }
    }
    if (baseName(w[0]) !== 'git')
      for (const x of w) if (x !== text && /[\s;&|\n]/.test(x) && gitRebases(x, depth + 1, out, seen) === 'unsure') return 'unsure'
  }
  return out
}

/** The reason a command asks because one of its rebases could move other branches (rebase.updateRefs), or null. Only a
 * real `git rebase` or `git pull` counts, judged by its own words: quoted text such as a commit message is data (F1).
 * `--update-refs`, or any abbreviation git accepts for it, asks; `--no-update-refs` before any `--` on that same rebase
 * is the lead's own fix for it. For every other one the effective setting is read across every scope at that command's
 * own `-C` folder (the hardened git read does not see the user's global or system config), outside the hardened
 * environment: `git config --get` runs nothing. True, a failed read, a `-c` that is not harmless, an unreadable
 * subcommand, and (where something must be read) a possible folder change or a variable that could change the config
 * git sees (HOME, XDG_CONFIG_HOME, GIT_CONFIG_*) all ask. Without a folder in opts nothing is read (no rule). */
/** Words that can set a variable (so maybe HOME) by name: mapfile, readarray, read, getopts, eval, let, `((`, printf -v
 * (also `-vNAME`). Run on the text with quotes and backslashes stripped. */
const SETTER_WORDS = /(?:^|[\s;&|(`{])(?:mapfile|readarray|read|getopts|eval|let)(?=[\s;&|)`}]|$)|\(\(|(?:^|[\s;&|(`{])printf\s+(?:[^;&|\n]*\s)?-v|(?:^|[\s;&|(`{])(?:declare|typeset|local|readonly|unset|builtin|command|time)(?=[\s;&|)`}]|$)|\$\[|\[\[|\$\{|[A-Za-z_]\[/
function updateRefsAsks(cmd, opts) {
  const text = String(cmd)
  if (!/\bgit\b/i.test(text)) return null
  const found = gitRebases(text)
  if (found === 'unsure') return UPDATE_REFS_REASON
  // Any spelling of --update-refs in the command asks, even with no folder to read from.
  if (found.some((r) => !r.alias && r.args.some(updateRefsWord))) return UPDATE_REFS_REASON
  if (!found.length || !opts?.cwd) return null
  // Where a setting or an alias has to be read, anything that may change the folder or the config git sees asks.
  const readUnsure = MAY_MOVE_FOLDER.test(text) || MAY_CHANGE_GIT_ENV.test(text) || /\b(HOME|XDG_CONFIG_HOME|GIT_[A-Z])|\$env:/.test(text) || /rebase\.updaterefs|--config-env|GIT_CONFIG|alias\./i.test(text) || SETTER_WORDS.test(text.replace(/["'\\]/g, ''))
  if (readUnsure && found.some((r) => r.alias)) return UPDATE_REFS_REASON
  const dirOf = (r) => {
    let dir = String(opts.cwd)
    for (const d of r.dirs) dir = resolve(dir, d)
    return dir
  }
  const rebases = []
  // A name that is not a built-in may be an alias. A shell (!) alias, a value git would unquote, an option before the
  // subcommand or another alias asks; an alias to rebase or pull is that rebase with the alias's words first.
  for (const r of found) {
    if (!r.alias) {
      rebases.push(r)
      continue
    }
    if (r.configs.some((c) => !HARMLESS_CONFIG.test(c))) return UPDATE_REFS_REASON
    let value
    try {
      value = execFileSync('git', ['-C', dirOf(r), 'config', '--get', `alias.${r.alias}`], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (e) {
      if (e?.status === 1) continue
      return UPDATE_REFS_REASON
    }
    if (/^\s*!/.test(value) || /["'\\]/.test(value)) return UPDATE_REFS_REASON
    const words = value.trim().split(/\s+/)
    const head = words[0] ?? ''
    if (head === 'rebase' || head === 'pull') rebases.push({ ...r, args: [...words.slice(1), ...r.args], pull: head === 'pull' })
    else if (!GIT_BUILTINS.has(head) || /\b(rebase|pull)\b/.test(value) || ['submodule', 'bisect', 'difftool', 'mergetool'].includes(head)) return UPDATE_REFS_REASON
  }
  for (const r of rebases) {
    if (r.args.some(updateRefsWord)) return UPDATE_REFS_REASON
    const end = r.args.indexOf('--')
    if (!r.pull && (end < 0 ? r.args : r.args.slice(0, end)).includes('--no-update-refs')) continue
    if (readUnsure || r.configs.some((c) => !HARMLESS_CONFIG.test(c))) return UPDATE_REFS_REASON
    try {
      const out = execFileSync('git', ['-C', dirOf(r), 'config', '--type=bool', '--get', 'rebase.updateRefs'], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      if (out.trim() === 'true') return UPDATE_REFS_REASON
    } catch (e) {
      if (e?.status !== 1) return UPDATE_REFS_REASON
    }
  }
  return null
}

const TRAILER_OPTIONS = {
  merge: LOCAL_MERGE_OPTIONS.merge,
  'cherry-pick': new Set([...LOCAL_MERGE_OPTIONS['cherry-pick'], '-n', '--no-commit'])
}
/** The only things a lead may add after a git command: cut the output short, or look at the state. Anchored at the end. */
const GIT_TRAILER = / (?:2>&1 )?\| tail (?:-\d+|-n \d+)$|; git status(?: -sb| --short)?$| && git log --oneline(?: -\d+)?$/

/** True when the whole command is one plain `git merge`, `git cherry-pick` or `git rebase` on the project's own local
 * branches, followed by one harmless trailer (GIT_TRAILER), run in one of the project's lead worktrees with a clean tree
 * and a branch checked out that is not main, master or a remote's default. The branch is read here, through the
 * hardened git, since shell syntax makes readBranch fail closed. Only the merge and moving-main rules use this, and only
 * to stay quiet. A command without a trailer says no (localMergeOk and today's path handle it). Any doubt says no. */
function worktreeGitTrailerOk(tool, cmd, opts) {
  if (!SHELL_TOOLS.has(tool)) return false
  try {
    const t = String(cmd).trim()
    const m = GIT_TRAILER.exec(t)
    if (!m) return false
    const core = t.slice(0, m.index)
    if (/[;&|`$(){}<>'"\r\n]/.test(core) || MAY_MOVE_FOLDER.test(core)) return false
    const [git, sub, ...args] = core.split(/\s+/)
    if (git !== 'git' || !['merge', 'cherry-pick', 'rebase'].includes(sub)) return false
    const refs = []
    let rebaseBranch = null
    if (sub === 'rebase') {
      if (args.length === 1 && LOCAL_MERGE_CONTROL.has(args[0])) {
        // control word alone: no ref named
      } else {
        // --no-update-refs first (the fix updateRefsAsks names) only stops the rebase moving other branches.
        let rest = args[0] === '--no-update-refs' ? args.slice(1) : args
        if (rest[0] === '--onto') {
          if (rest.length < 3) return false
          refs.push(rest[1])
          rest = rest.slice(2)
        }
        if (rest.length < 1 || rest.length > 2 || rest.some((a) => a.startsWith('-'))) return false
        refs.push(...rest)
        if (rest.length === 2 && /^[0-9a-f]{7,40}$/i.test(rest[1])) return false
        if (rest.length === 2) rebaseBranch = rest[1]
      }
    } else {
      const allowed = TRAILER_OPTIONS[sub]
      let control = false
      const sources = []
      for (const a of args) {
        if (a.startsWith('-')) {
          if (!allowed.has(a)) return false
          if (LOCAL_MERGE_CONTROL.has(a)) control = true
        } else sources.push(a)
      }
      if (control ? sources.length > 0 || args.length !== 1 : sources.length === 0) return false
      for (const s of sources) {
        if (sub === 'cherry-pick' && s.includes('..')) {
          const ends = s.split('..')
          if (ends.length !== 2 || !ends[0] || !ends[1] || ends[1].startsWith('.') || ends[0].endsWith('.')) return false
          refs.push(...ends)
        } else refs.push(s)
      }
    }
    const cwd = resolve(String(opts?.cwd ?? ''))
    const project = resolve(String(opts?.project ?? ''))
    if (!opts?.cwd || !opts?.project) return false
    const name = win32.basename(cwd)
    if (resolve(project, '.claude', 'worktrees', name).toLowerCase() !== cwd.toLowerCase()) return false
    if (!worktreeLinkOk(cwd, name)) return false
    const run = hardenedGitRun(cwd)
    if (!run) return false
    const branch = run(['symbolic-ref', '--quiet', '--short', 'HEAD']).trim()
    const forbidden = new Set(['main', 'master'])
    const { remotes, defaults } = remoteDefaults(run)
    for (const d of defaults) forbidden.add(d)
    const bad = (n) => {
      const x = n.toLowerCase()
      return forbidden.has(x) || remotes.some((r) => x.startsWith(r.toLowerCase() + '/') && forbidden.has(x.slice(r.length + 1)))
    }
    if (!branch || bad(branch)) return false
    // A rebase that names a branch to switch to must name the one already checked out.
    if (rebaseBranch !== null && rebaseBranch !== branch) return false
    for (const o of refs) {
      if (/^[0-9a-f]{7,40}$/i.test(o)) {
        if (!run(['rev-parse', '--verify', '--quiet', o + '^{commit}']).trim()) return false
      } else {
        if (!/^[A-Za-z0-9._/-]+$/.test(o) || o.includes('..') || o.startsWith('-') || o.endsWith('/') || bad(o)) return false
        if (!run(['rev-parse', '--verify', '--quiet', 'refs/heads/' + o]).trim()) return false
      }
    }
    return true
  } catch {
    return false
  }
}

/** Whether one rm target is the lead's own scratchpad (or inside it) or a worktree folder (or inside it), by what is on
 * the disk: the real path sits where its spelling says (no link on the way), the target is no link, and nothing in it
 * is a symlink or junction. Anything missing, unreadable or too big says no. */
function ownRemovable(t, base, opts) {
  if (!t || NEVER_LITERAL.test(t) || GLOB_CHARS.test(t)) return false
  const lex = winPath(t, base)
  const place = lex === null ? null : ownPlace(lex, opts)
  if (!place || place.segs.some((s) => !s || s === '.' || s === '..')) return false
  if (place.kind === 'scratch' && place.segs.length < 3) return false
  const real = realpathSync.native(lex).toLowerCase()
  const realRoot = realpathSync.native(place.root).toLowerCase().replace(/\\+$/, '')
  if (!real.startsWith(realRoot + '\\')) return false
  const realSegs = real.slice(realRoot.length + 1).split('\\')
  if (realSegs.length !== place.segs.length || realSegs.some((s, i) => s !== place.segs[i])) return false
  if (lstatSync(lex).isSymbolicLink()) return false
  // A worktree may be another live session's: only one with nothing at risk (a git checkout, no change, nothing untracked).
  if (place.kind === 'worktree') {
    if (!worktreeClean(join(place.root, place.segs[0]), place.segs[0])) return false
  }
  let seen = 0
  const stack = [lex]
  while (stack.length) {
    const dir = stack.pop()
    if (!lstatSync(dir).isDirectory()) continue
    for (const name of readdirSync(dir)) {
      if (++seen > WALK_CAP) return false
      const p = dir + '\\' + name
      const st = lstatSync(p)
      if (st.isSymbolicLink()) return false
      if (st.isDirectory()) stack.push(p)
    }
  }
  return true
}

const CACHE_NAMES = new Set(['node_modules', '.vite', '.next', 'dist', 'build', 'coverage', '__pycache__', '.pytest_cache', '.ruff_cache'])

/** Whether one rm target is a build cache inside the project (or one of its worktrees) that holds nothing git knows:
 * a real, non-link folder named like a cache, spelled where it really is, below the repo root with no nested checkout
 * on the way, no link and no .git inside, and git lists no tracked and no un-ignored file under it. Any doubt says no. */
function cacheRemovable(t, base, opts) {
  try {
    if (!t || /[\\/]$/.test(t) || NEVER_LITERAL.test(t) || GLOB_CHARS.test(t) || t.split(/[\\/]/).includes('..')) return false
    const project = winPath(opts?.project, '')
    const lex = winPath(t, base)
    if (!project || lex === null || !lex.startsWith(project + '\\')) return false
    const segs = lex.slice(project.length + 1).split('\\')
    // Nothing at or under a .git folder (or file): git lists nothing there, so ls-files below would prove nothing.
    if (segs.some((s) => !s || s === '.' || s === '..' || s === '.git')) return false
    if (!CACHE_NAMES.has(segs[segs.length - 1])) return false
    const realCase = realpathSync.native(lex)
    if (realCase.toLowerCase() !== lex) return false
    if (lstatSync(lex).isSymbolicLink() || !lstatSync(lex).isDirectory()) return false
    // The repo this folder belongs to: the project root, or the worktree it sits in.
    let repo = String(opts.project)
    let depth = 0
    if (segs[0] === '.claude' && segs[1] === 'worktrees' && segs.length >= 3) {
      repo = join(String(opts.project), '.claude', 'worktrees', segs[2])
      depth = 3
      if (!worktreeLinkOk(repo, segs[2])) return false
    } else if (!lstatSync(join(repo, '.git')).isDirectory()) return false
    if (segs.length <= depth) return false
    // No folder between the target and the repo root holds a .git entry (a nested checkout).
    for (let i = depth + 1; i < segs.length; i++) {
      const dir = join(repo, ...segs.slice(depth, i))
      try {
        lstatSync(join(dir, '.git'))
        return false
      } catch {
        // none there
      }
    }
    // Nothing inside is a link or a .git.
    let seen = 0
    const stack = [lex]
    while (stack.length) {
      const dir = stack.pop()
      for (const name of readdirSync(dir)) {
        if (++seen > WALK_CAP || name.toLowerCase() === '.git') return false
        const p = dir + '\\' + name
        const st = lstatSync(p)
        if (st.isSymbolicLink()) return false
        if (st.isDirectory()) stack.push(p)
      }
    }
    const run = hardenedGit(repo)
    if (run === null) return false
    const rootCase = realpathSync.native(repo)
    if (!realCase.toLowerCase().startsWith(rootCase.toLowerCase() + '\\')) return false
    const spec = ':(literal,icase)' + realCase.slice(rootCase.length + 1).replace(/\\/g, '/')
    return run(['ls-files', '--cached', '--', spec]).length === 0 && run(['ls-files', '--others', '--exclude-standard', '--', spec]).length === 0
  } catch {
    return false
  }
}

/** True when the whole command is `rm` with recursive options on plain literal paths that are all the lead's own
 * scratchpad or a worktree (see ownRemovable), alone or after one leading plain `cd <abs> &&`: nothing else in it, so no
 * earlier command can plant a link. Only the recursive-delete rule uses this, and only to stay quiet. */
function ownRecursiveDelete(tool, cmd, opts) {
  if (tool !== 'Bash') return false
  try {
    let text = cmd
    let base = winPath(opts.cwd, '')
    const lead = DELETE_LEADING_CD.exec(text)
    if (lead) {
      base = winPath(lead[1], '')
      text = text.slice(lead[0].length)
    }
    if (/[\n\r;&|<>()`$]/.test(text)) return false
    const { commands, subs } = shellWords(text)
    if (subs.length || commands.length !== 1) return false
    const [first, ...args] = commands[0]
    if (first !== 'rm' && first !== 'rm.exe') return false
    const targets = []
    let literal = false
    for (const a of args) {
      if (!literal && a === '--') literal = true
      else if (!literal && a.startsWith('-')) {
        if (!/^-[A-Za-z]+$/.test(a)) return false
      } else targets.push(a)
    }
    const own = (t) => {
      try {
        return ownRemovable(t, base, opts)
      } catch {
        return false
      }
    }
    return targets.length > 0 && targets.every((t) => own(t) || cacheRemovable(t, base, opts))
  } catch {
    return false
  }
}

/** Like needsUser, but { reason, text } (text: the command text that matched, '' when not known), or null. */
function needsUserWhy(tool, input, extra = [], opts = {}) {
  if (tool.startsWith(BROWSER_PREFIX)) {
    const why = browserNeedsUser(tool, input)
    if (why) return { reason: why, text: '' }
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(input?.command ?? '')
    const view = shellView(tool, (tool === 'Bash' && noteAppendHead(cmd, opts)) || cmd)
    // Computed once, and only for a command that is a merge or cherry-pick at all.
    const localMerge =
      (/^\s*git\s+(merge|cherry-pick)\s/.test(cmd) && localMergeOk(tool, cmd, opts)) ||
      (/^\s*git\s+(merge|cherry-pick|rebase)\s/.test(cmd) && worktreeGitTrailerOk(tool, cmd, opts))
    for (const [reason, re, quoted, env] of COMMAND_RULES) {
      const text = env ? view.env : quoted ? view.shell : view.shell.replace(QUOTED, '""')
      if (reason === RECURSIVE_DELETE && ownRecursiveDelete(tool, cmd, opts)) continue
      if (re === MERGE_RULE && localMerge) continue
      if (re.test(text))
        return { reason: re === MERGE_RULE ? mergeReason(reason, view.shell.replace(QUOTED, '""'), opts) : reason, text: matchedText(re, text) }
    }
    const web = webOutside(view.shell, view.env); if (web) return { reason: WEB_REASON, text: web }
    const refs = updateRefsAsks(cmd, opts)
    if (refs) return { reason: refs, text: '' }
    const hit = {}
    if (!localMerge && wordsMain(view.shell, 0, opts?.branch, hit, onRemoteDefault(cmd, opts))) return { reason: moveReason(view.shell, opts), text: hit.text ?? '' }
    // After the push and merge reading, so a variable that holds `git pull` keeps its merge reason.
    const bare = bareVariableCommand(view.shell); if (bare) return { reason: WEB_REASON, text: bare }
    if (deleteOutside(view.data, opts)) return { reason: DELETE_OUTSIDE, text: '' }
    for (const r of extra) if (r.kind === 'command' && r.re.test(cmd)) return { reason: r.reason, text: '' }
  }
  if (FILE_TOOLS.has(tool)) {
    const p = String(input?.file_path ?? input?.notebook_path ?? '')
    for (const [reason, re] of PATH_RULES) if (re.test(p)) return { reason, text: p }
    for (const r of extra) if (r.kind === 'path' && r.re.test(p)) return { reason: r.reason, text: '' }
  }
  return null
}

// ---- Standing permissions for browser leads --------------------------------------------------------------------
// The user can give a lead a scoped grant (sites and kinds of action). Jarvis's main process signs the grants file;
// the guard checks the signature, then turns a would-ask browser action into an allow only when the tab's site is
// granted. The guard never sees the page, so the site comes from the Tab Context text that every claude-in-chrome
// tool result ends with, read from the session transcript and parsed as hostile input. Anything doubtful: no grant.

const GRANT_KINDS = new Set(['drag', 'type', 'key', 'network'])
const TAIL_BYTES = 4 * 1024 * 1024

/** The parsed body of the signed grants file, or null: no lead, no file or key, or a signature that does not verify.
 * A throw is left to the caller, which treats it as no grant. */
function signedGrantsBody({ lead, grantsFile, grantsKey } = {}) {
  if (!lead || typeof lead !== 'string' || !grantsFile || !grantsKey || !existsSync(grantsFile)) return null
  const file = JSON.parse(readFileSync(grantsFile, 'utf8'))
  if (typeof file?.body !== 'string' || typeof file?.sig !== 'string') return null
  const key = createPublicKey({ key: Buffer.from(String(grantsKey), 'base64'), format: 'der', type: 'spki' })
  if (!verify(null, Buffer.from(file.body), key, Buffer.from(file.sig, 'base64'))) return null
  return JSON.parse(file.body)
}

/** The grants that apply to this lead right now: signed, for this lead, not expired. Any problem gives []. */
export function loadGrants({ lead, grantsFile, grantsKey } = {}) {
  try {
    const list = signedGrantsBody({ lead, grantsFile, grantsKey })?.grants
    if (!Array.isArray(list)) return []
    const now = Date.now()
    return list.filter(
      (g) => g && typeof g.id === 'string' && g.lead === lead && typeof g.expiresAt === 'number' && now < g.expiresAt && Array.isArray(g.sites)
    )
  } catch {
    return []
  }
}

/** loadGrants from the environment variables a lead's session carries. */
export function grantsFor(env = {}) {
  return loadGrants({ lead: env.JARVIS_LEAD, grantsFile: env.JARVIS_GRANTS, grantsKey: env.JARVIS_GRANTS_KEY })
}

// ---- Standing permissions for downloads --------------------------------------------------------------------------
// One user yes on a batch of downloads of the same kind, whose links are in the lead's goal, lets that lead run that
// one program on those exact links until the goal ends. Jarvis offers and signs it (in the same file, as `downloads`);
// the guard checks the signature, the exact shape of the command, and that the granted link was the only reason to ask.

/** Shell syntax of any kind (and anything outside printable ASCII): such a command is never a download shape. */
const DL_SHELL_SYNTAX = /[;&|<>$`(){}\\!]|[^ -~]/
/** An unquoted word: plain characters only, so it means exactly what it says (no glob, home or comment). */
const DL_PLAIN_WORD = /^[A-Za-z0-9._\-/:,+@%=]+$/
const DL_URL = /^https?:\/\/[^/?#\s]+\S*$/i
const DL_VALUE = /^(?:\d+(?:\.\d+)?|\d+:[0-5]\d:[0-5]\d)$/
/** Programs a download grant is never offered or honoured for. */
const DL_NEVER = new Set(['git', 'gh', 'rm', 'del', 'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'env', 'timeout', 'nohup', 'xargs'])
/** The only options a download may carry after its link. */
const DL_OPTIONS = new Set(['--start', '--end'])
const DL_MAX = 20
/** What the granted link is swapped for before the command is read again: a request to this computer. */
const DL_STAND_IN = 'http://127.0.0.1/'

const sameWords = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((w, i) => w === b[i])
const dlNever = (word) => DL_NEVER.has(baseName(String(word)).replace(/\.(?:cmd|bat|com)$/, '').toLowerCase())
/** True when any word of the program prefix is a program a grant is never for (a wrapper or shell can run anything). */
const dlNeverPrefix = (prefix) => !Array.isArray(prefix) || prefix.some(dlNever)

/** One word's meaning: an unquoted plain word, or a word wrapped whole in one pair of quotes with no quote inside. */
function dlWord(raw) {
  const q = raw[0]
  if (q === '"' || q === "'") {
    if (raw.length < 3 || raw[raw.length - 1] !== q) return null
    const inner = raw.slice(1, -1)
    return /["']/.test(inner) ? null : inner
  }
  return DL_PLAIN_WORD.test(raw) ? raw : null
}

/** The raw words, their meanings and where the link is; null for anything but the one simple shape. */
function dlParse(command) {
  if (typeof command !== 'string' || DL_SHELL_SYNTAX.test(command)) return null
  const raw = command.trim().split(/ +/)
  const words = []
  for (const r of raw) {
    const w = r ? dlWord(r) : null
    if (w === null) return null
    words.push(w)
  }
  const links = words.flatMap((w, i) => (w.includes('://') ? [i] : []))
  if (links.length !== 1) return null
  const at = links[0]
  if (at < 1 || !DL_URL.test(words[at])) return null
  // A leading NAME=value is a setting for the command, not a program.
  if (words[0].includes('=')) return null
  const rest = words.slice(at + 1)
  if (rest.length % 2) return null
  for (let k = 0; k < rest.length; k += 2) if (!DL_OPTIONS.has(rest[k]) || !DL_VALUE.test(rest[k + 1])) return null
  return { raw, at, prefix: words.slice(0, at), url: words[at], rest }
}

/** A download command's shape: the program words before its one http(s) link, the link, and the `--name number`
 * pairs after it. null for anything else: shell syntax, a second link, other options, quotes inside a word. */
export function downloadShape(command) {
  const p = dlParse(command)
  return p && { prefix: p.prefix, url: p.url, rest: p.rest }
}

/** A goal word as a link: surrounding quotes, brackets and <> taken off, and trailing . , ; : */
function goalToken(t) {
  let s = t
  for (let prev = ''; s !== prev; ) {
    prev = s
    s = s.replace(/^["'([{<]+/, '').replace(/["')\]}>.,;:]+$/, '')
  }
  return s
}

/** The download grant Jarvis may offer for a batch of commands: 2 to 20 commands of one shape with the same program
 * words, every link written word for word in the goal, and a program that is not git, gh, a delete or a shell. */
export function downloadOffer(commands, goal) {
  if (!Array.isArray(commands) || commands.length < 2 || commands.length > DL_MAX || typeof goal !== 'string') return null
  const shapes = commands.map(downloadShape)
  if (shapes.some((s) => !s)) return null
  const prefix = shapes[0].prefix
  if (!shapes.every((s) => sameWords(s.prefix, prefix)) || dlNeverPrefix(prefix)) return null
  const tokens = new Set(goal.split(/\s+/).map(goalToken))
  if (!shapes.every((s) => tokens.has(s.url))) return null
  return { prefix: [...prefix], urls: [...new Set(shapes.map((s) => s.url))] }
}

/** The download grants that apply to this lead right now: signed, for this lead, not expired, well formed. Any problem gives []. */
export function loadDownloadGrants({ lead, grantsFile, grantsKey } = {}) {
  try {
    const list = signedGrantsBody({ lead, grantsFile, grantsKey })?.downloads
    if (!Array.isArray(list)) return []
    const now = Date.now()
    const words = (a) => Array.isArray(a) && a.length > 0 && a.every((w) => typeof w === 'string')
    return list.filter(
      (d) => d && typeof d.id === 'string' && d.lead === lead && typeof d.expiresAt === 'number' && now < d.expiresAt && words(d.prefix) && words(d.urls) && !dlNeverPrefix(d.prefix)
    )
  } catch {
    return []
  }
}

/** The lead's download grant that covers this would-ask shell command, or null. The reason string alone is not trusted:
 * the command is read again with the granted link swapped for a request to this computer, and passes only when nothing
 * else in it asks. A rule that matched the link's own text (a .env path, a user's rule) still asks. */
function downloadGrant(input, why, rules, opts, ctx) {
  if (why?.reason !== WEB_REASON) return null
  if (typeof ctx.lead !== 'string' || !ctx.lead || (ctx.agentId !== undefined && ctx.agentId !== null)) return null
  const cmd = input?.command
  const p = dlParse(cmd)
  if (!p) return null
  for (const r of rules) if (r.kind === 'command' && r.re.test(cmd)) return null
  const g = loadDownloadGrants(ctx).find((d) => sameWords(d.prefix, p.prefix) && d.urls.includes(p.url))
  if (!g) return null
  const rebuilt = p.raw.map((w, i) => (i === p.at ? DL_STAND_IN : w)).join(' ')
  return needsUserWhy('Bash', { ...input, command: rebuilt }, rules, opts) ? null : g
}

// ---- The /watch script on the user's own video links -------------------------------------------------------------
// The installed /watch script may fetch a link without asking only when the site is on the fixed list below, the user
// wrote the link (Jarvis signs those into the same file, as `links`), the script is byte for byte the pinned one, and
// --no-whisper is there, so nothing can be uploaded for cloud speech reading.

const WATCH_HOSTS = new Set(['youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'x.com', 'twitter.com', 'instagram.com'].flatMap((h) => [h, `www.${h}`, `m.${h}`]))
/** sha256 of every Python file of the pinned /watch version. Any other content asks. */
const WATCH_PINS = {
  'watch.py': 'f8f27db11d9a6f222c524f3c3b6b192f83780d0bfd9789b59235b783ccd1d8d7',
  'config.py': '377db1bd524e653708e3579268f40364dbdeeaac553f72db6ad4fc5da482dee6',
  'download.py': '018c43434b4377e8f979543c46359a80f8749b91225f2b47b0a3929c59202eed',
  'frames.py': '399c72a1d57b879961b6829172ed1177bb717b4afb93bb6df4be20654873c289',
  'transcribe.py': '9260a2c8b4375dd06592f03e633271eb662f928b564533e43382f7886c9e442d',
  'whisper.py': 'b00a7cd8dd57e0cf524a2bff18adf716b813d71fd61399967684152708315500',
  'setup.py': 'b4bc14748bc01871762a38048639b22b45c0b00dae0fd6d0a36bcaca953afe2a'
}
const WATCH_URL_CHARS = /^[A-Za-z0-9._~\-/?&=%+:,@#]+$/
/** Files in the folder yt-dlp runs in that would change what it does or which programs run. */
const WATCH_PLANTED = /^(?:python3?|yt-dlp|ffmpeg|ffprobe|deno|node|bun|qjs)(?:\..*)?$/i
const WATCH_PLUGINS = /^(?:yt_dlp_plugins|yt-dlp-plugins)$/i
/** yt-dlp settings and plugins under the home folder: if any exists, ask. Never read. */
const WATCH_HOME_CONFIG = ['yt-dlp.conf', 'yt-dlp.conf.txt', '.yt-dlp', 'yt-dlp-plugins', ...['.config', 'AppData/Roaming'].flatMap((d) => [`${d}/yt-dlp`, `${d}/yt-dlp.conf`, `${d}/yt-dlp-plugins`]), 'AppData/Roaming/yt-dlp.conf.txt']

/** The raw words of a one-line command, split at spaces, each bare or wholly quoted; null for anything else. */
function watchWords(command) {
  if (typeof command !== 'string' || CONTROL.test(command)) return null
  const word = /(?:"[^"]*"|'[^']*'|[^ "']+)(?= |$)/y
  const words = []
  for (let at = 0; at < command.length; ) {
    if (command[at] === ' ') {
      at++
      continue
    }
    word.lastIndex = at
    const m = word.exec(command)
    if (!m) return null
    words.push(m[0])
    at = word.lastIndex
  }
  return words
}

/** `python|python3 -I <script> <URL> --no-whisper [--start V] [--end V]`, options in any order; else null. */
function watchParse(command) {
  const raw = watchWords(command)
  if (!raw || (raw[0] !== 'python' && raw[0] !== 'python3') || raw[1] !== '-I') return null
  const s = 2
  if (raw.length < s + 3) return null
  const quoted = (w) => w[0] === '"' || w[0] === "'"
  const script = quoted(raw[s]) ? raw[s].slice(1, -1) : raw[s]
  // Inside double quotes the shell still expands these; a bare word must be plain.
  if (quoted(raw[s]) ? /[$`\\!]/.test(script) : !DL_PLAIN_WORD.test(script)) return null
  const at = s + 1
  const url = quoted(raw[at]) ? raw[at].slice(1, -1) : raw[at]
  if (!WATCH_URL_CHARS.test(url) || (!quoted(raw[at]) && /[&#?]/.test(url))) return null
  const host = /^https:\/\/([^/?#]+)/.exec(url)?.[1]
  if (!host || !WATCH_HOSTS.has(host)) return null
  let noWhisper = 0
  const seen = new Set()
  for (let k = at + 1; k < raw.length; k++) {
    if (raw[k] === '--no-whisper') noWhisper++
    else if (DL_OPTIONS.has(raw[k]) && !seen.has(raw[k]) && DL_VALUE.test(raw[k + 1] ?? '')) seen.add(raw[k++])
    else return null
  }
  return noWhisper === 1 ? { raw, at, script, url } : null
}

/** The scripts folder when `script` is exactly the installed plugin's watch.py under `home`, else null. */
function watchFolder(script, home) {
  const base = String(home).replace(/\\/g, '/').replace(/\/+$/, '')
  const forms = [base]
  // Git Bash spells C:/... as /c/... too.
  if (/^[A-Za-z]:/.test(base)) forms.push(`/${base[0].toLowerCase()}${base.slice(2)}`)
  const cache = '.claude/plugins/cache/claude-video/watch'
  for (const form of forms) {
    const head = `${form}/${cache}/`
    if (!script.startsWith(head)) continue
    const m = /^(\d+\.\d+\.\d+)\/skills\/watch\/scripts\/watch\.py$/.exec(script.slice(head.length))
    if (m) return join(String(home), cache, m[1], 'skills/watch/scripts')
  }
  return null
}

/** The folder holds the pinned files unchanged, no other Python file, and no subfolder but __pycache__. */
function watchPinned(dir, pins) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__pycache__' && e.isDirectory()) continue
    if (!e.isFile() || (/\.(?:py|pyc|pyd|pyw)$/i.test(e.name) && !Object.hasOwn(pins, e.name))) return false
  }
  return Object.entries(pins).every(([name, hash]) => createHash('sha256').update(readFileSync(join(dir, name))).digest('hex') === hash)
}

/** True when this would-ask command is the pinned /watch script on a link the user wrote, for this lead or the
 * Director's main session. As with downloads, the command is read again without the link and must then not ask.
 * `ctx.home` and `ctx.watchPins` are for tests only: the hook never sets them. A throw means no. */
function watchLink(event, input, why, rules, opts, ctx) {
  if (why?.reason !== WEB_REASON || (ctx.agentId !== undefined && ctx.agentId !== null)) return false
  const who = typeof ctx.lead === 'string' && ctx.lead ? ctx.lead : ctx.director === true ? 'director' : null
  if (!who) return false
  const cmd = input?.command
  const p = watchParse(cmd)
  if (!p || rules.some((r) => r.kind === 'command' && r.re.test(cmd))) return false
  const links = signedGrantsBody({ lead: who, grantsFile: ctx.grantsFile, grantsKey: ctx.grantsKey })?.links
  if (!Array.isArray(links) || !links.some((l) => l?.lead === who && Array.isArray(l.urls) && l.urls.includes(p.url))) return false
  const dir = watchFolder(p.script, ctx.home ?? homedir())
  if (!dir || !watchPinned(dir, ctx.watchPins ?? WATCH_PINS)) return false
  const cwd = event?.cwd
  if (typeof cwd !== 'string' || !cwd) return false
  if (readdirSync(cwd, { withFileTypes: true }).some((e) => WATCH_PLUGINS.test(e.name) || (!e.isDirectory() && WATCH_PLANTED.test(e.name)))) return false
  if (WATCH_HOME_CONFIG.some((n) => existsSync(join(String(ctx.home ?? homedir()), n)))) return false
  const rebuilt = p.raw.map((w, i) => (i === p.at ? DL_STAND_IN : w)).join(' ')
  return !needsUserWhy('Bash', { ...input, command: rebuilt }, rules, opts)
}

/** For a run refused only for lacking -I or --no-whisper: the exact command that would pass; else ''. */
function watchHint(event, input, why, rules, opts, ctx) {
  const cmd = String(input?.command ?? '').trim()
  let fixed = cmd.replace(/^(python3?) +(?!-I )/, '$1 -I ')
  if (!fixed.includes('--no-whisper')) fixed += ' --no-whisper'
  if (fixed === cmd) return ''
  return watchLink(event, { ...input, command: fixed }, why, rules, opts, ctx)
    ? `To fetch this link without asking (captions only, nothing is uploaded), run exactly: ${fixed} . `
    : ''
}

/** The last 4 MB of a file as lines (the first, possibly cut, line dropped when the file is longer). */
function tailLines(file) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got)
      if (!n) break
      got += n
    }
    const lines = buf.subarray(0, got).toString('utf8').split('\n')
    return start > 0 ? lines.slice(1) : lines
  } finally {
    closeSync(fd)
  }
}

/** What the transcript says about the browser tools: ids of their calls, which have results, and the latest result. */
function chromeHistory(file) {
  const names = new Map()
  const uses = new Map()
  const results = new Map()
  // A session can write its own transcript (a shell command, a file tool). Any non-browser tool call after the latest
  // browser call, or a result written twice, means the record may be forged, so no grant applies until the lead looks again.
  let seq = 0
  let lastChromeUse = -1
  let lastOther = -1
  let tainted = false
  for (const line of tailLines(file)) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const content = e?.message?.content
    if (!Array.isArray(content)) continue
    // Claude Code writes real tool calls only as assistant (tool_use) and user (tool_result) records, and also writes its own
    // copies of requests (api-request-blob). Only real turn records count; re-check this if Claude Code ever moves tool blocks.
    // A forger can already write a real-looking record, so skipping the others loosens nothing.
    if (e.type !== 'assistant' && e.type !== 'user') continue
    for (const b of content) {
      seq++
      if (b?.type === 'tool_use' && typeof b.id === 'string' && e.type === 'assistant') {
        if (names.has(b.id)) tainted = true
        names.set(b.id, String(b.name ?? ''))
        uses.set(b.id, b)
        if (String(b.name ?? '').startsWith(BROWSER_PREFIX)) lastChromeUse = seq
        else lastOther = seq
      } else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string' && e.type === 'user') {
        if (results.has(b.tool_use_id)) tainted = true
        results.set(b.tool_use_id, b)
        if (!names.get(b.tool_use_id)?.startsWith(BROWSER_PREFIX)) lastOther = seq
      }
    }
  }
  const calls = [...names].filter(([, n]) => n.startsWith(BROWSER_PREFIX)).map(([id]) => id)
  // Map keeps insertion order, which is transcript order: the last chrome result is the latest.
  let latest = null
  let latestId = null
  for (const [id, r] of results)
    if (names.get(id)?.startsWith(BROWSER_PREFIX)) {
      latest = r
      latestId = id
    }
  return { calls, results, latest, latestId, latestCall: uses.get(latestId), tainted: tainted || lastOther > lastChromeUse }
}

const TAB_LINE = /^\s*• tabId (\d+): ".*" \("([^"\s]+)"\)$/

const TRAILING_TEXT = [
  /^<system-reminder>[\s\S]*<\/system-reminder>$/,
  /^Screenshot saved to: [^\n]*$/,
  /^Include the saved path\(s\) in your response so they can be attached for the user\.$/
]
/** A block a real result adds after the Tab Context: an image, a system-reminder, or the two lines a saved screenshot adds. */
function isTrailingBlock(b) {
  if (b?.type === 'image') return true
  return b?.type === 'text' && typeof b.text === 'string' && TRAILING_TEXT.some((re) => re.test(b.text.trim()))
}

/** The tabs in a result's Tab Context: Map tabId -> { title, url }, or null when anything is off. */
function parseTabContext(result) {
  const all = result?.content
  if (!Array.isArray(all)) return null
  // Real results add a few known blocks after the Tab Context; nothing else may follow it.
  const blocks = [...all]
  while (blocks.length && isTrailingBlock(blocks[blocks.length - 1])) blocks.pop()
  const last = blocks.length - 1
  if (last < 1 || blocks[last]?.type !== 'text' || typeof blocks[last].text !== 'string') return null
  const lines = blocks[last].text.replace(/^\n+/, '').replace(/\s+$/, '').split('\n')
  let i = 0
  if (lines[i++] !== 'Tab Context:') return null
  if (/^- Executed on tabId:/.test(lines[i] ?? '')) {
    if (!/^- Executed on tabId: \d+$/.test(lines[i])) return null
    i++
  }
  if (lines[i++] !== '- Available tabs:') return null
  const tabs = new Map()
  for (; i < lines.length; i++) {
    const m = TAB_LINE.exec(lines[i])
    if (!m) return null
    const id = Number(m[1])
    if (tabs.has(id)) return null
    tabs.set(id, { title: lines[i].slice(lines[i].indexOf(': "') + 3, lines[i].lastIndexOf('" ("')), url: m[2] })
  }
  return tabs
}

/** Pages with accounts, logins, payments or security settings are never covered by a grant. */
const ACCOUNTISH =
  /(^|[^a-z0-9])(log[-_]?in|sign[-_]?in|sign[-_]?up|register|auth|authenticat\w*|authori[sz]\w*|oauth\d*|sso|account|settings?|preferences|profile|billing|payment|pay|cart|wallet|checkout|subscription|password|session|security|2fa|mfa|verify)(s|es)?([^a-z0-9]|$)/i
const ACCOUNTISH_TITLE = /sign[\s-]?in|log[\s-]?in|password|account settings|billing|checkout/i

const STILL_TOOLS = new Set(['tabs_context_mcp', 'read_page', 'get_page_text', 'find', 'read_console_messages'])
const STILL_ACTIONS = new Set(['screenshot', 'wait', 'zoom', 'scroll', 'hover', 'scroll_to'])

/** True when a drag really moves the pointer: both ends are known and differ. Anything else is a click. */
function dragMoves(input) {
  const a = input?.start_coordinate
  const b = input?.coordinate
  const ok = (c) => Array.isArray(c) && c.length === 2 && c.every((n) => Number.isFinite(n))
  return ok(a) && ok(b) && (a[0] !== b[0] || a[1] !== b[1])
}

/** True for a browser call that does not move the page, so the Tab Context of its result shows where the tab is. */
function pageStill(name, input) {
  if (STILL_TOOLS.has(name)) return true
  if (name === 'browser_batch')
    return Array.isArray(input?.actions) && input.actions.length > 0 && input.actions.every((a) => typeof a?.name === 'string' && a.name !== 'browser_batch' && pageStill(a.name, a.input))
  if (name !== 'computer') return false
  const action = String(input?.action ?? '')
  if (action === 'type') return typeof input?.text === 'string' && !/[\r\n\t\v\f\x85\u2028\u2029]/.test(input.text)
  return action === 'left_click_drag' ? dragMoves(input) : STILL_ACTIONS.has(action)
}

/** { host } for a tab that a grant could cover, or { error } saying why none can. */
function tabSite(ctx, tabId) {
  if (!ctx.transcript || !existsSync(ctx.transcript)) return { error: 'no transcript' }
  const { calls, results, latest, latestId, latestCall, tainted } = chromeHistory(ctx.transcript)
  if (tainted) return { error: 'another tool ran after the latest browser call' }
  if (calls.some((id) => !results.has(id))) return { error: 'a browser call is still running' }
  const prev = ctx.previousSeen
  if (prev && prev !== ctx.toolUseId && !results.has(prev)) return { error: 'another browser call (perhaps a parallel one, or a helper\'s) ran in between, with no result in this transcript' }
  if (!latest) return { error: 'no browser result yet' }
  // Only a call the guard itself saw can vouch for the tab: a forged call and result in the transcript carry an id it never saw.
  if (!Array.isArray(ctx.seenIds) || !ctx.seenIds.includes(latestId)) return { error: 'the latest browser result is for a call this guard did not see' }
  // The guard also records every call that could write or run something, the lead's and its helpers' alike. A helper's
  // shell never shows in the lead's transcript but could forge a browser call into it, so the call the tie rests on
  // must be the last one recorded before this call, and the lead's own. No recorded call before this one (the record
  // deleted, emptied or unreadable) vouches for nothing, so the browser-call record alone never ties a tab.
  const last = ctx.lastCall
  if (!last || typeof last !== 'object') return { error: 'the record of calls holds no call before this one' }
  if (!last.id) return { error: 'some calls went unrecorded after the latest browser call' }
  if (last.id !== latestId || last.n !== latestCall?.name) return { error: "another tool (perhaps a helper's) ran after the latest browser call" }
  if (last.h) return { error: "the latest browser call was a helper's" }
  // The Tab Context of a call that moves the page can show the address before the redirect.
  if (!pageStill(String(latestCall?.name ?? '').slice(BROWSER_PREFIX.length), latestCall?.input)) return { error: 'the latest browser call may have moved the page' }
  const tabs = parseTabContext(latest)
  if (!tabs) return { error: 'no readable Tab Context' }
  const tab = tabs.get(tabId)
  if (!tab) return { error: 'tab not in the latest Tab Context' }
  let url
  try {
    url = new URL(tab.url)
  } catch {
    return { error: 'unreadable tab address' }
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return { error: 'tab is not a plain web page', never: true }
  let where = url.pathname + ' ' + url.search + ' ' + url.hash
  try {
    where += ' ' + decodeURIComponent(where)
  } catch {
    // keep the raw form
  }
  if (ACCOUNTISH.test(where) || ACCOUNTISH_TITLE.test(tab.title)) return { error: 'account page', never: true }
  return { host: url.host.toLowerCase() }
}

const MOVER_ACTIONS = new Set(['left_click', 'right_click', 'double_click', 'triple_click', 'key', 'left_click_drag', 'type'])
const CREDENTIAL_WORDS =
  /\b(password|passcode|passphrase|pin|card|cvv|cvc|expiry|iban|sort code|account number|username|user name|e-?mail|log[\s-]?in|sign[\s-]?in|2fa|otp|one-time|verification code|security code|secret|token|api key)\b/i
const GRANT_KEY_NAME = /^(enter|return|backspace|delete|space|f([1-9]|1[0-2]))$/

/** The grant kind an action that would ask belongs to, or null when no grant can cover it. */
function grantKind(name, input) {
  if (name === 'read_network_requests') return 'network'
  if (name !== 'computer') return null
  const action = String(input?.action ?? '')
  return action === 'left_click_drag' ? 'drag' : action === 'type' ? 'type' : action === 'key' ? 'key' : null
}

/** Whether the action's own content is fit for a grant, whatever the site. */
function grantContentOk(kind, input) {
  if (kind === 'network') return true
  const summary = String(input?.action_summary ?? '').trim()
  if (!summary || RISKY_EFFECT.test(summary)) return false
  if (kind === 'drag') return true
  if (kind === 'type') {
    const text = input?.text
    if (typeof text !== 'string' || CREDENTIAL_WORDS.test(summary)) return false
    return !/[\r\n\t\v\f\x85]/.test(text) && !text.includes(String.fromCharCode(0x2028)) && !text.includes(String.fromCharCode(0x2029)) &&!/[^\s@]+@[^\s@]+/.test(text) && !/\d(?:\D{0,2}\d){11,}/.test(text)
  }
  // key: one key, or one key with only shift held; repeat at most 50
  const repeat = input?.repeat
  if (repeat !== undefined && repeat !== null && !(Number.isInteger(Number(repeat)) && Number(repeat) >= 1 && Number(repeat) <= 50)) return false
  const parts = String(input?.text ?? '').trim().toLowerCase().split(/\s+/)
  if (parts.length !== 1) return false
  const combo = parts[0].split('+')
  const last = combo.pop()
  if (!combo.every((m) => m === 'shift')) return false
  if (last === '@') return false
  return SAFE_KEYS.has(last) || GRANT_KEY_NAME.test(last) || [...last].length === 1
}

const SPLIT_HINT =
  'A standing permission would cover this batch but for its order: a granted action comes after a click, key press or other action that may have moved the page. Split the batch so the granted action is its own call.'
const tieHint = (why) =>
  `A standing permission may cover this site, but Jarvis cannot tie this tab to a site (${why}). ` +
  'Take a screenshot or call tabs_context_mcp on that tab first, as a call of its own with no other tool running at the same time (not even in parallel), then run the action again.'
const hostHint = (host) => `A standing permission covers this kind of action, but not on this tab's site (${host}), so it did not apply.`
const TABBED_HINT =
  'A standing permission never covers typed text holding a tab or line break: a tab moves focus to fields and buttons Jarvis cannot see. Click each text box and type one field at a time.'
const FORM_HINT =
  "A standing permission never covers form_input: it can set choices, checkboxes and hidden fields and fire the page's change handlers. On a granted site, click the text box and use the computer tool's type action, one field at a time."
const HELPER_HINT =
  "A standing permission is not honoured for a helper (sub-agent): another session can write a helper's transcript, so Jarvis cannot tie its tab to a site. The lead should make this call itself."
const BREAKS = new RegExp('[\\r\\n\\t\\v\\f\\x85' + String.fromCharCode(0x2028, 0x2029) + ']')

/**
 * For a browser action that would ask: { allow: true, grant } when a standing permission covers it, else
 * { allow: false, why, hint? } saying why the lead's live grant did not apply (hint: what the agent can fix),
 * or null when the lead holds no live grant or the call is malformed.
 */
function browserGrant(tool, input, ctx, grants) {
  const name = tool.slice(BROWSER_PREFIX.length)
  const batch = name === 'browser_batch'
  const items = batch ? input?.actions : [{ name, input }]
  if (!Array.isArray(items) || !items.length || !grants.length) return null
  // A helper's call is never covered: the lead or a sibling helper can write a helper's transcript unseen.
  if (ctx.agentId !== undefined && ctx.agentId !== null) return { allow: false, why: 'helper', hint: HELPER_HINT }
  const offers = (kind) => grants.some((g) => g.sites.some((s) => Array.isArray(s?.kinds) && s.kinds.includes(kind)))
  const needed = []
  const tabIds = new Set()
  let moved = false
  let late = false
  for (const item of items) {
    if (typeof item?.name !== 'string' || !item.input || typeof item.input !== 'object') return null
    if (batch && (item.name === 'navigate' || item.name === 'tabs_create_mcp')) return { allow: false, why: 'batch' }
    tabIds.add(item.input.tabId)
    const action = item.name === 'computer' ? String(item.input.action ?? '') : ''
    let kind = null
    if (browserNeedsUser(BROWSER_PREFIX + item.name, item.input)) {
      kind = grantKind(item.name, item.input)
      if (!kind) return { allow: false, why: 'tool', hint: item.name === 'form_input' && offers('type') ? FORM_HINT : undefined }
      if (!grantContentOk(kind, item.input)) {
        const tabbed = kind === 'type' && typeof item.input.text === 'string' && BREAKS.test(item.input.text)
        return { allow: false, why: 'content', hint: tabbed && offers('type') ? TABBED_HINT : undefined }
      }
      needed.push(kind)
      if (moved) late = true
    }
    // A granted drag or type does not move the page by itself; any other click, key or drag might.
    // A drag that ends where it starts is a click.
    if (MOVER_ACTIONS.has(action) && ((kind !== 'drag' && kind !== 'type') || (kind === 'drag' && !dragMoves(item.input)))) moved = true
  }
  if (!needed.length) return null
  const [tabId] = [...tabIds]
  if (tabIds.size !== 1 || !Number.isInteger(tabId)) return { allow: false, why: 'batch' }
  if (!needed.every(offers)) return { allow: false, why: 'kind' }
  const site = tabSite(ctx, tabId)
  if (!site.host) return site.never ? { allow: false, why: 'page' } : { allow: false, why: 'tie', hint: tieHint(site.error) }
  let id = null
  for (const kind of needed) {
    const g = grants.find((x) =>
      x.sites.some((s) => typeof s?.host === 'string' && s.host.toLowerCase() === site.host && Array.isArray(s.kinds) && s.kinds.includes(kind) && GRANT_KINDS.has(kind))
    )
    if (!g) return { allow: false, why: 'host', hint: hostHint(site.host) }
    id ??= g.id
  }
  if (late) return { allow: false, why: 'batch', hint: SPLIT_HINT }
  return { allow: true, grant: id }
}

/** A click whose action_summary names money, sending or an account still asks on a local page. Stems on purpose: any doubt asks. */
const LOCAL_STILL_ASKS =
  /\b(purchas\w*|buy\w*|bought|pay\w*|paid|check\w*[\s-]?out\w*|order\w*|pre-?order\w*|bid\w*|offer\w*|donat\w*|cart\w*|basket\w*|bag\w*|trial\w*|plan\w*|subscri\w*|unsubscri\w*|upgrad\w*|downgrad\w*|billing|transfer\w*|withdraw\w*|withdrew|authori[sz]\w*|send\w*|sent|post\w*|publish\w*|shar(e|es|ed|ing)|invit\w*|sign\w*[\s-]?(in|up)|log\w*[\s-]?in|regist\w*|password\w*|submit\w*|position\w*|account\w*)\b/i
/** Keys that may repeat (1 to 10 presses) on a lead-created localhost tab: Tab, with at most shift held. Nothing else repeats. */
const LOCAL_REPEAT_KEYS = ['tab']
function localTabKey(input) {
  const repeat = Number(input?.repeat)
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) return false
  const keys = String(input?.text ?? '').trim().toLowerCase().split(/\s+/)
  if (keys.length !== 1) return false
  const parts = keys[0].split('+')
  const last = parts.pop()
  return LOCAL_REPEAT_KEYS.includes(last) && parts.every((m) => m === 'shift')
}
const LOCAL_CLICKS = new Set(['left_click', 'right_click', 'double_click', 'triple_click'])
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/

/** Ids of the tabs the lead itself opened: a tabs_create_mcp call in the lead's own transcript (never a sidechain or helper
 * entry) that the guard saw, whose result says "Created new tab. Tab ID: N" (or "Executed on tabId: N"). */
function leadCreatedTabs(ctx) {
  const created = new Set()
  if (!ctx.transcript || !existsSync(ctx.transcript) || !Array.isArray(ctx.seenIds)) return created
  const creates = new Set()
  // The guard's own record of calls: an id counts only when it was recorded as the lead's own tabs_create_mcp.
  const recorded = new Set((Array.isArray(ctx.calls) ? ctx.calls : []).filter((c) => c?.n === BROWSER_PREFIX + 'tabs_create_mcp' && !c.h && typeof c.id === 'string').map((c) => c.id))
  for (const line of tailLines(ctx.transcript)) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const content = e?.message?.content
    if (!Array.isArray(content) || (e.type !== 'assistant' && e.type !== 'user')) continue
    if (e.isSidechain === true || e.agentId !== undefined || e.isApiErrorMessage) continue
    for (const b of content) {
      if (b?.type === 'tool_use' && e.type === 'assistant' && b.name === BROWSER_PREFIX + 'tabs_create_mcp' && typeof b.id === 'string' && ctx.seenIds.includes(b.id) && recorded.has(b.id)) creates.add(b.id)
      else if (b?.type === 'tool_result' && e.type === 'user' && creates.has(b.tool_use_id)) {
        // Page text can sit in the result, so trust one id only: on the first line of the first text block, and no other id anywhere.
        const texts = (Array.isArray(b.content) ? b.content : []).filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text)
        if (!texts.length) continue
        const ID_LINE = /^\s*(?:Created new tab\.? Tab ID:?|- Executed on tabId:)\s*(\d+)\s*$/i
        const first = ID_LINE.exec(texts[0].split(/\r?\n/)[0])
        if (!first) continue
        const all = new Set()
        for (const t of texts) for (const m of t.matchAll(new RegExp(ID_LINE.source, 'gim'))) all.add(Number(m[1]))
        if (all.size === 1 && all.has(Number(first[1]))) created.add(Number(first[1]))
      }
    }
  }
  return created
}

/**
 * True when a browser call that would ask may run with no grant: a drag, a network read or a described click, in a tab
 * the lead itself opened that tabSite ties to localhost or 127.0.0.1. Typing, form_input, keys, uploads and scripts
 * never pass here. Any doubt is false.
 */
function localTabAllows(tool, input, ctx) {
  const name = tool.slice(BROWSER_PREFIX.length)
  const batch = name === 'browser_batch'
  const items = batch ? input?.actions : [{ name, input }]
  if (!Array.isArray(items) || !items.length) return false
  if (ctx.agentId !== undefined && ctx.agentId !== null) return false
  if (ctx.seenFailed) return false
  const tabIds = new Set()
  let moved = false
  let local = 0
  for (const item of items) {
    if (typeof item?.name !== 'string' || !item.input || typeof item.input !== 'object') return false
    if (item.name === 'browser_batch' || item.name === 'navigate' || item.name === 'tabs_create_mcp') return false
    tabIds.add(item.input.tabId)
    const action = item.name === 'computer' ? String(item.input.action ?? '') : ''
    let stays = false
    if (browserNeedsUser(BROWSER_PREFIX + item.name, item.input)) {
      const summary = String(item.input.action_summary ?? '').trim()
      if (item.name === 'read_network_requests') {
        if (!grantContentOk('network', item.input)) return false
      } else if (action === 'key') {
        if (!localTabKey(item.input) || !summary || RISKY_EFFECT.test(summary) || LOCAL_STILL_ASKS.test(summary)) return false
      } else if (LOCAL_CLICKS.has(action) || action === 'left_click_drag') {
        if (!summary || LOCAL_STILL_ASKS.test(summary)) return false
        if (action === 'left_click_drag' && dragMoves(item.input)) stays = true
      } else return false
      if (moved) return false
      local++
    }
    if (MOVER_ACTIONS.has(action) && !stays) moved = true
  }
  if (!local) return false
  const [tabId] = [...tabIds]
  if (tabIds.size !== 1 || !Number.isInteger(tabId)) return false
  const site = tabSite(ctx, tabId)
  if (!site.host || !LOCAL_HOST.test(site.host)) return false
  return leadCreatedTabs(ctx).has(tabId)
}

const MAX_SEEN = 50

/** The seen file for one session: next to the grants file, named with a sanitised session id (and a short hash, so two ids never share one). */
export function seenFile(grantsFile, sessionId) {
  const id = String(sessionId)
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60)
  return `${grantsFile}.seen.${safe}-${createHash('sha256').update(id).digest('hex').slice(0, 8)}.json`
}

const MAX_CALLS = 100
/** Tools that only read files: a helper using them between the lead's look and its granted call changes nothing. */
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
/** Stands for calls that ran but could not be recorded. */
const GAP = { id: '', n: '', h: 1 }
// Guards for one session run at once (parallel calls, helpers), so the record is read and written under a lock file.
// A lock older than this was left by a guard that crashed or hung; waiting longer than this gives up (the hook has 10 s).
const LOCK_STALE_MS = 2000
const LOCK_WAIT_MS = 3000
const RETRY = Symbol('retry')

// A full record is about 15 KB (100 calls) or 2 KB (50 ids); a bigger file is bad and never read, so a huge one
// cannot run the hook out of memory or past its timeout.
const MAX_RECORD_BYTES = 64 * 1024

const callsFile = (file) => file.replace(/\.json$/, '.calls.json')
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** The file's text, or null when it is missing, unreadable or larger than `max` bytes. */
function readText(file, max = MAX_RECORD_BYTES) {
  try {
    if (statSync(file).size > max) return null
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}
/** A record file's JSON; throws when it is unreadable, too big or not JSON. */
function readRecord(file) {
  const text = readText(file)
  if (text === null) throw new Error('bad record')
  return JSON.parse(text)
}
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, file)
    return true
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // nothing to clean
    }
    return false
  }
}

/** Runs fn(stillMine) holding the lock file, and returns what it returns (fn returns RETRY to start again);
 * undefined when the lock cannot be had in time or fn throws. */
function withLock(lock, fn) {
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`
  const start = Date.now()
  while (Date.now() - start < LOCK_WAIT_MS) {
    let fd
    try {
      fd = openSync(lock, 'wx')
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) return undefined
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          // Set the stale lock aside under a name of our own (a rename, so one guard takes it), then try again.
          const aside = `${lock}.${token}.stale`
          renameSync(lock, aside)
          rmSync(aside, { force: true })
          continue
        }
      } catch {
        // gone or taken meanwhile
      }
      pause(2 + Math.floor(Math.random() * 7))
      continue
    }
    const got = Date.now()
    try {
      writeFileSync(fd, token)
    } catch {
      // an empty lock is never ours, so fn retries and the lock goes stale
    } finally {
      closeSync(fd)
    }
    try {
      const out = fn(() => Date.now() - got < LOCK_STALE_MS && readText(lock, 256) === token)
      if (out !== RETRY) return out
    } catch {
      return undefined
    } finally {
      try {
        if (readText(lock, 256) === token) rmSync(lock, { force: true })
      } catch {
        // left to go stale
      }
    }
  }
  return undefined
}

/** Marks the record as missing calls, so the next guard counts unknown calls since the latest browser call. */
function markMissed(file) {
  try {
    writeFileSync(`${file}.miss`, String(Date.now()))
  } catch {
    // nothing more can be done
  }
}

const validCall = (c) => typeof c?.id === 'string' && typeof c.n === 'string' && (c.h === undefined || c.h === 1)

/**
 * Under the lock: reads this session's record and adds this call before any decision. For a browser call, the last 50
 * chrome tool_use ids seen (`ids`, the record before this call). For every call but plainly read-only ones, the last
 * 100 calls of the lead and its helpers; `lastCall` is the latest before this one (undefined when none is recorded).
 * An unreadable, half-written or oversized record, or a lock that cannot be had, fails: no grant applies, and the record
 * is written afresh (a bad record of calls starts with a gap, so the next granted call needs a fresh look).
 */
function noteSeen(ctx, tool) {
  const file = seenFile(ctx.grantsFile, ctx.sessionId)
  if (typeof ctx.toolUseId !== 'string' || !ctx.toolUseId) {
    markMissed(file)
    return { ids: [], failed: true }
  }
  const browser = tool.startsWith(BROWSER_PREFIX)
  const entry = { id: ctx.toolUseId, n: tool, ...(ctx.agentId !== undefined && ctx.agentId !== null ? { h: 1 } : {}) }
  const log = callsFile(file)
  const miss = `${file}.miss`
  const out = withLock(`${file}.lock`, (mine) => {
    let failed = false
    let ids = []
    if (browser && existsSync(file)) {
      try {
        const j = readRecord(file)
        if (Array.isArray(j?.ids) && j.ids.every((x) => typeof x === 'string')) ids = j.ids
        else failed = true
      } catch {
        failed = true
      }
    }
    let calls = []
    if (existsSync(log)) {
      try {
        const j = readRecord(log)
        if (Array.isArray(j?.calls) && j.calls.every(validCall)) calls = j.calls
        else throw new Error('bad record')
      } catch {
        calls = [GAP]
        failed = true
      }
    }
    // Take the miss mark by renaming it aside, so a mark written meanwhile stays for the next guard.
    let missed = false
    try {
      renameSync(miss, `${miss}.${process.pid}.taken`)
      missed = true
      rmSync(`${miss}.${process.pid}.taken`, { force: true })
    } catch {
      // no mark
    }
    const prior = [...calls.filter((c) => c.id !== entry.id), ...(missed ? [GAP] : [])]
    if (!mine()) {
      if (missed) markMissed(file)
      return RETRY
    }
    if (browser && !writeAtomic(file, JSON.stringify({ ids: [...ids.filter((x) => x !== entry.id), entry.id].slice(-MAX_SEEN) }))) failed = true
    if (!writeAtomic(log, JSON.stringify({ calls: [...prior, entry].slice(-MAX_CALLS) }))) {
      markMissed(file)
      failed = true
    }
    // Lost the lock while writing (a stall long enough for another guard to take it over): that guard may have read the
    // record before these writes and may overwrite them, so this call can be lost from it. Ownership never comes back,
    // so one check after both writes covers a loss between them too.
    if (!mine()) {
      markMissed(file)
      failed = true
    }
    return { ids, failed, lastCall: prior.at(-1), calls: prior }
  })
  if (!out) {
    markMissed(file)
    return { ids: [], failed: true }
  }
  return out
}

function readApprovals(file) {
  if (!file || !existsSync(file)) return []
  try {
    const list = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/** The Discord bot token file's name (and the approval PIN file's), joined by a hyphen or underscore: prose and the camel-case module name stay usable. */
// Only the FILE form is refused (the name followed by a dot or a glob character, or its 8.3 short name), so a code
// identifier or env var with the same words stays usable. Quotes, carets and backslashes are dropped first, so
// shell tricks such as a quoted half or a caret inside the name do not hide it.
const BOT_FILE_NAME = /discord[-_](?:token|pin)[.*?[]|discor~\d/i
const stripTricks = (s) => s.replace(/["'`^\\]/g, '')
const namesBotFile = (flat) => BOT_FILE_NAME.test(stripTricks(flat))
// Jarvis's data folder (the flattened input holds paths with doubled backslashes) next to a glob that would sweep up the token file.
const DATA_FOLDER_REF = /(?:appdata|roaming)[^"]{0,120}?jarvis|JARVIS_USER_DATA/i
const SWEEPING_GLOB = /[*?]\.b[a-z*?]*|discord[^"\s\\/]*[*?]/i
// A glob character in the path segment directly under the data folder (built from parts so this file can be edited by a session).
const GLOB_UNDER_DATA = new RegExp(['(?:app', 'data|ro', 'aming)[^"]{0,120}?jar', String.raw`vis[\\/]+[^\\/\s,}]*[*?[]`].join(''), 'i')
function reachesDataFolderByGlob(flat) {
  if (DATA_FOLDER_REF.test(flat) && SWEEPING_GLOB.test(flat)) return true
  return GLOB_UNDER_DATA.test(flat.replace(/["'`^]/g, ''))
}

/** The hook's decision for one PreToolUse event: { allow: true } (with `grant` when a standing permission covered it)
 * or { allow: false, message }. `grants` is { lead, grantsFile, grantsKey, transcript, sessionId, toolUseId, agentId }. */
export function decide(event, approvalsFile, rulesFile, grants = {}) {
  const tool = String(event?.tool_name ?? '')
  const input = event?.tool_input ?? {}
  // A session never reads, writes or names the grants: they come only from the user's yes, through Jarvis.
  let flat = ''
  try {
    flat = JSON.stringify(input) ?? ''
  } catch {
    flat = String(input)
  }
  if (/browser-grants|JARVIS_GRANTS/i.test(flat))
    return {
      allow: false,
      message:
        "Standing permissions for the browser are written only by Jarvis from the user's yes: a session may not read, write or name the grants file. " +
        'This action was not run and cannot be approved. If you need a standing permission, tell the Director which site and which actions.'
    }
  // The same for the Discord bot token file: only Jarvis itself keeps it. Checked before rules, approvals and grants.
  if (namesBotFile(flat) || reachesDataFolderByGlob(flat))
    return {
      allow: false,
      message:
        "Jarvis's Discord bot token is kept only by Jarvis itself (so is the Discord approval PIN): a session may not read, write, copy or name the file that holds either. " +
        'This action was not run and cannot be approved. If something about Discord messages needs changing, tell the Director.'
    }
  // No session reads or sends mail through an MCP tool; the launch settings deny the known mail servers, this catches any other.
  if (mailTool(tool))
    return {
      allow: false,
      message: `${tool} looks like a mail tool, and no Jarvis session or helper may use mail tools. This action was not run and cannot be approved.`
    }
  // The Director and front voice start with the claude.ai connectors off; should one appear anyway, it is not used.
  if (!grants.lead && tool.startsWith('mcp__claude_ai_'))
    return {
      allow: false,
      message: `${tool} is a claude.ai connector, which the Director and front voice do not use. This action was not run and cannot be approved. Start a lead with \`connectors\` for work that needs one.`
    }
  const ctx = { ...grants }
  const browser = tool.startsWith(BROWSER_PREFIX)
  // No session id or tool_use_id, or a record that cannot be kept, means no grant can apply.
  if (browser) ctx.seenFailed = true
  // Every call that could write or run something is recorded, the lead's and its helpers' alike (this hook runs for every tool).
  if (!READ_ONLY_TOOLS.has(tool) && ctx.grantsFile && typeof ctx.sessionId === 'string' && ctx.sessionId) {
    const seen = noteSeen(ctx, tool)
    if (browser && typeof ctx.toolUseId === 'string' && ctx.toolUseId) {
      ctx.seenIds = seen.ids
      ctx.previousSeen = seen.ids[seen.ids.length - 1]
      ctx.seenFailed = seen.failed
      ctx.lastCall = seen.lastCall
      ctx.calls = seen.calls
    }
  }
  // A rules file that was named but is missing or broken refuses everything: no rule can be known to hold.
  let rules
  try {
    if (rulesFile && !existsSync(rulesFile)) throw new Error('missing')
    rules = readRules(rulesFile)
  } catch {
    return { allow: false, message: `Jarvis's rules file ${rulesFile} is missing or broken; restart Jarvis.` }
  }
  // A rule with `leads` binds only a lead and its helpers; the Director and Jarvis's own sessions have no lead.
  const no = refusedRule(tool, input, ctx.lead ? rules : rules.filter((r) => !r.leads), String(event?.cwd ?? ''))
  if (no?.leads)
    return {
      allow: false,
      message:
        `${no.reason} is Jarvis's own data or the project map, which only the Director and Jarvis change: you may read it, but nothing there may be created, changed, moved or deleted by a lead. ` +
        'This action was not run and cannot be approved. If what is there should change, put the change you want in your progress note, or report it to the Director.'
    }
  if (no)
    return {
      allow: false,
      message:
        `${no.reason} is read-only for Jarvis: you may read files there, but nothing may be created, changed, moved or deleted. ` +
        `This action was not run and cannot be approved. Read with the Read, Grep and Glob tools; anything that has to change there is the user's to do.`
    }
  // A lead never pushes, whatever the user approves: the Director pushes. No key, so nothing can unlock it.
  const pushText = ctx.lead && SHELL_TOOLS.has(tool) ? PUSH_RULE.match(shellView(tool, String(input?.command ?? '')).shell) : null
  if (pushText !== null)
    return {
      allow: false,
      message:
        "Leads never push: Jarvis's Director pushes. This was not run and cannot be approved. " +
        matchedNote(pushText) +
        "Commit your work, write 'ready to push' with the branch and the checks that passed in docs/progress.md, and report to the Director."
    }
  const whyOpts = {
    branch: ctx.branch,
    branchKnown: ctx.branchKnown,
    project: ctx.project ?? event?.cwd,
    sessionId: ctx.sessionId,
    cwd: String(event?.cwd ?? '')
  }
  const why = needsUserWhy(tool, input, rules, whyOpts)
  if (!why) return { allow: true }
  // A lead's signed download grant covers a command whose only reason to ask is the granted link (see downloadGrant).
  if (tool === 'Bash' && ctx.lead) {
    let g = null
    try {
      g = downloadGrant(input, why, rules, whyOpts, ctx)
    } catch {
      g = null
    }
    if (g) return { allow: true, grant: g.id }
  }
  // The pinned /watch script on a video link the user wrote (see watchLink).
  let watchNote = ''
  if (tool === 'Bash') {
    try {
      if (watchLink(event, input, why, rules, whyOpts, ctx)) return { allow: true, grant: 'watch-link' }
      watchNote = watchHint(event, input, why, rules, whyOpts, ctx)
    } catch {
      watchNote = ''
    }
  }
  const reason = why.reason
  const note = matchedNote(why.text) + scriptNote(tool, input, why.text)
  let hint = watchNote
  let grantWhy
  if (tool.startsWith(BROWSER_PREFIX) && !ctx.seenFailed) {
    try {
      if (localTabAllows(tool, input, ctx)) return { allow: true }
    } catch {
      // any doubt asks
    }
    let g = null
    try {
      g = browserGrant(tool, input, ctx, loadGrants(ctx))
    } catch {
      g = null
    }
    if (g?.allow) return { allow: true, grant: g.grant }
    if (g?.hint) hint = g.hint + ' '
    grantWhy = g?.why
  }
  const parts = keyParts(tool, input, event?.cwd, ctx.project)
  const key = actionKey(tool, parts.input, parts.where)
  const approvals = readApprovals(approvalsFile)
  if (approvals.includes(key)) {
    writeFileSync(approvalsFile, JSON.stringify(approvals.filter((k) => k !== key)))
    return { allow: true, used: key }
  }
  const trimmed = hint.trim()
  return {
    allow: false,
    key,
    reason,
    hint: trimmed || undefined,
    // A hint only comes from browserGrant after it found a live grant for this lead, and says what the agent can fix.
    near: trimmed ? true : undefined,
    // Why the lead's live grant did not apply (a short code), when it holds one.
    grantWhy,
    message:
      `Jarvis always asks the user before ${reason}. This action was not run. ${note}${hint}` +
      `Report it to the Director (or, if you are the Director, call ask_user) with approval key ${key} and exactly what it would do; ` +
      `once the user says yes, run the identical command again. Do not try another way round this.`
  }
}

/* eslint-disable no-control-regex, no-misleading-character-class */
// A copy of INVISIBLE in src/main/waiting.ts (this hook is standalone and cannot import .ts): it must match.
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const oneLine = (v) =>
  String(v ?? '')
    .replace(new RegExp(INVISIBLE.source, 'gu'), '\uFFFD')
    .replace(new RegExp(CONTROL.source + '+', 'g'), ' ')
    .trim()
/* eslint-enable no-control-regex, no-misleading-character-class */

/** "Matched: `text`. " for a refusal message: one line, cut to about 80 characters; '' when there is no text. */
function matchedNote(text) {
  const t = oneLine(text)
  if (!t) return ''
  return `matched: \`${t.length > 80 ? t.slice(0, 77) + '...' : t}\`. `
}

/** When the matched text sits in a script fed to an interpreter (a heredoc), a note that Jarvis cannot tell it from commands. */
function scriptNote(tool, input, text) {
  const cmd = String(input?.command ?? '')
  if (tool !== 'Bash' || !text) return ''
  if (/<<-?\s*["']?\w/.test(cmd) && cmd.slice(cmd.indexOf('\n') + 1).includes(text.slice(0, 30)))
    return 'The matched text is inside a script or heredoc, which Jarvis cannot tell from commands; to write text into a file, use the Edit or Write tool. '
  // Text echoed or printed into a file: the file can be run later, so it is read as commands.
  if (/>/.test(cmd.replace(/[0-9]*>&[0-9]+/g, '')) && cmd.includes(text.slice(0, 30)))
    return 'The matched text is written to a file by a redirect, and Jarvis cannot tell it from commands that run; to write text into a file, use the Edit or Write tool. '
  return ''
}

/** The action in plain words: one line, cut to 200 characters with an ellipsis. The full tool name is always shown, special wording only for exact tool names, and every input key it did not show is appended. */
export function describeAction(tool, input) {
  const i = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const shownKeys = new Set()
  const str = (k) => {
    if (typeof i[k] !== 'string') return undefined
    shownKeys.add(k)
    return i[k]
  }
  let text
  if (tool === 'Bash') text = `Bash: ${str('command') ?? ''}`
  else if (tool === BROWSER_PREFIX + 'computer') {
    const action = str('action') ?? 'computer'
    const typed = str('text')
    const at = Array.isArray(i.coordinate) ? ` at ${(shownKeys.add('coordinate'), i.coordinate.join(','))}` : ''
    const said = str('action_summary')
    text = `${tool}: ${action}${typed !== undefined ? ` "${typed}"` : ''}${at}${said !== undefined ? ` (the lead says: ${said})` : ''}`
  } else if (tool === BROWSER_PREFIX + 'navigate') text = `${tool}: navigate to ${str('url') ?? ''}`
  else text = tool
  const rest = {}
  for (const k of Object.keys(i)) if (!shownKeys.has(k)) rest[k] = i[k]
  if (Object.keys(rest).length || text === tool) {
    let j = ''
    try {
      j = JSON.stringify(rest) ?? ''
    } catch {
      j = ''
    }
    text = `${text} ${j}`
  }
  // Line breaks are shown, not flattened; any other control or invisible character marks the line as partial.
  // A tab is plain spacing. A literal \u23CE in the input would pass for a real line break, so it is odd too.
  const spaced = text.replace(/\t/g, ' ')
  const lined = spaced.replace(/\r?\n/g, ' \u23CE ')
  const odd = spaced.includes('\u23CE') || CONTROL.test(lined) || INVISIBLE.test(lined)
  let t = oneLine(lined)
  if (t.length > 200) t = t.slice(0, 199) + '\u2026'
  return odd ? t + ' [shown in part: the full action behind this key holds control or hidden characters; ask the lead for all of it and say so when asking]' : t
}

/** Where a lead's refusals are logged: next to the approvals file. */
export function refusalLogFile(approvalsFile) {
  return join(dirname(approvalsFile), 'refusals.jsonl')
}

/** The refusal log line for a refused call: the input goes in (when small) so Jarvis can check the key against it and word the action itself. */
export function refusalRecord(event, d, lead, project) {
  const tool = String(event?.tool_name ?? '')
  const parts = keyParts(tool, event?.tool_input, event?.cwd, project)
  const input = JSON.stringify(parts.input ?? {}).length <= 32768 ? parts.input : undefined
  const where = parts.where
  return { at: Date.now(), lead, session: event?.session_id, tool, key: d.key, reason: d.reason, what: describeAction(tool, event?.tool_input), input, where, grantWhy: d.grantWhy }
}

const readHead = (dir) => execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
/** The command may change folder or git dir before git runs, so the folder read here could be the wrong one. Over-matches on purpose. */
const MAY_MOVE_FOLDER = /(?:^|[^\w-])(?:cd|pushd|popd|chdir|set-location|push-location|pop-location|sl)(?![\w-])|--chdir|--git-dir|--work-tree|GIT_DIR|GIT_WORK_TREE|core\.worktree/i
/** The branch checked out where a git command in the event runs (`git -C dir` honoured), read only for commands that
 * name reset, rebase or cherry-pick; undefined otherwise. Unreadable, or a command that may change folder or git dir
 * first, counts as main, so the rule asks. `read` is the HEAD reader (injectable for tests). */
export function currentBranch(event, read = readHead) {
  return readBranch(event, read).name
}

/** currentBranch, and whether the name was really read (`known`): a fail-closed 'main' is not known, and neither is
 * the 'HEAD' a detached checkout gives. Only the wording of a refusal uses `known`. */
export function readBranch(event, read = readHead) {
  const cmd = String(event?.tool_input?.command ?? '')
  if (!SHELL_TOOLS.has(String(event?.tool_name ?? '')) || !/\b(reset|rebase|cherry-pick|merge)\b/i.test(cmd)) return { name: undefined, known: false }
  const unread = { name: 'main', known: false }
  const t = cmd.trim()
  // Allowlist: one plain git call, at most one `-C <dir>` before the subcommand, no shell syntax anywhere.
  const m = /^git(?:\s+-C\s+([^\s-][^\s]*|-[^\s]+))?\s+[A-Za-z]/.exec(t)
  if (!m || /[;&|`$(){}<>'"\r\n]/.test(t) || MAY_MOVE_FOLDER.test(t)) return unread
  let dir = String(event?.cwd ?? '') || process.cwd()
  if (m[1] && !/^[A-Za-z0-9._/:-]+$/.test(m[1])) return unread
  if (m[1]) dir = resolve(dir, m[1])
  try {
    const out = String(read(dir)).trim()
    return out ? { name: out, known: out !== 'HEAD' } : unread
  } catch {
    return unread
  }
}

/** Whether an unattended run is open: the run log parses, is version 1 and has not ended. */
function awayRunOpen(file) {
  try {
    if (!file) return false
    const log = JSON.parse(readFileSync(file, 'utf8'))
    return log?.version === 1 && log.endedAt === null
  } catch {
    return false
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain) {
  let raw = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => (raw += c))
  process.stdin.on('end', () => {
    let event
    try {
      event = JSON.parse(raw || '{}')
    } catch {
      process.stderr.write('Jarvis guard could not read the tool call, so it was not run.')
      process.exit(2)
    }
    try {
      const env = process.env
      if (String(event?.tool_name ?? '') === 'AskUserQuestion' && awayRunOpen(env.JARVIS_RUN_LOG)) {
        process.stderr.write('Nobody can answer while the user is away during an unattended run. Write the question in the progress note or park it, and go on with other agreed work.')
        process.exit(2)
      }
      const head = readBranch(event)
      const d = decide(event, env.JARVIS_APPROVALS, env.JARVIS_RULES, {
        lead: env.JARVIS_LEAD,
        director: env.JARVIS_DIRECTOR === '1',
        grantsFile: env.JARVIS_GRANTS,
        grantsKey: env.JARVIS_GRANTS_KEY,
        transcript: event?.transcript_path,
        sessionId: event?.session_id,
        toolUseId: event?.tool_use_id,
        // Present only when the call comes from a helper (sub-agent): no grant applies to it.
        agentId: event?.agent_id,
        branch: head.name,
        branchKnown: head.known,
        project: env.CLAUDE_PROJECT_DIR || event?.cwd
      })
      if (d.allow) {
        // While the user is away only the Director's own push and stop_lead skip the prompt; their own checks still apply.
        const tool = String(event?.tool_name ?? '')
        if (env.JARVIS_DIRECTOR === '1' && !env.JARVIS_LEAD && !event?.agent_id && (tool === 'mcp__jarvis__push' || tool === 'mcp__jarvis__stop_lead') && awayRunOpen(env.JARVIS_RUN_LOG)) {
          // Exit only once the output is flushed, so a pipe cannot cut it short.
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: "The user is away during an unattended run; Jarvis's own push and stop_lead checks apply." } }), () => process.exit(0))
          return
        }
        process.exit(0)
      }
      if (d.key && env.JARVIS_LEAD && env.JARVIS_APPROVALS) {
        // A failed write must never change the decision.
        try {
          appendFileSync(refusalLogFile(env.JARVIS_APPROVALS), JSON.stringify(refusalRecord(event, d, env.JARVIS_LEAD, env.CLAUDE_PROJECT_DIR || event?.cwd)) + '\n')
        } catch {
          // ignored on purpose
        }
      }
      // During an unattended run the refusal is parked for the user: the decision, key and exit code stay as they are.
      const parked = d.key && awayRunOpen(env.JARVIS_RUN_LOG)
        ? ' The user is away during an unattended run, so this is parked for them; do not wait for an answer or retry it another way, go on with other agreed work. If they say yes later, the identical action will be let through.'
        : ''
      process.stderr.write(d.message + parked)
      process.exit(2)
    } catch (e) {
      // A guard that fails open is worse than none.
      process.stderr.write(`Jarvis guard failed (${e?.name ?? 'error'}), so the action was not run.`)
      process.exit(2)
    }
  })
}
