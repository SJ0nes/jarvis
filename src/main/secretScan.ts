// A scan for credentials in the commits about to be pushed. A TypeScript port of the path and content rules in
// .claude/hooks/check_secrets.py (keep the two in step). A finding names the rule, the file and the short commit,
// never the matched value: the result goes into logs, inbox items and the Director's transcript.

export interface Finding {
  pattern: string
  file: string
  /** First 7 characters of the commit that added it; '' when the text was not from a commit. */
  commit: string
}

const PATH_RULES: [string, RegExp][] = [
  ['service account key', /service-account.*\.json$/i],
  ['token file', /(^|\/)[^/]*token[^/]*\.(txt|json)$/i],
  ['dotenv', /(^|\/)\.env(\.(?!example$)|$)/i],
  ['private key', /\.(pem|p12|pfx|key)$/i],
  ['api key file', /(^|\/)[^/]*(api_key|apikey|secret)[^/]*\.(txt|json)$/i],
  ['passphrase or password file', /(^|\/)[^/]*(passphrase|password|passwd)[^/]*\.(txt|json)$/i]
]

const SERVER_ONLY = '(JARVIS_HOOK_TOKEN|JARVIS_STATUS_TOKEN)'

const CONTENT_RULES: [string, RegExp][] = [
  ['PEM private key block', /BEGIN [A-Z ]*PRIVATE KEY/],
  ['Anthropic API key', /sk-ant-[A-Za-z0-9_-]{16,}/],
  ['Resend API key', /\bre_[A-Za-z0-9_-]{20,}/],
  ['Google API key', /\bAIza[A-Za-z0-9_-]{30,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['Supabase secret key', /\bsb_secret_[A-Za-z0-9_-]{20,}/],
  ['Stripe secret key', /\b[sr]k_live_[A-Za-z0-9]{20,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['service account private_key field', /"private_key"\s*:\s*"-----BEGIN/],
  ['value for a server-only variable', new RegExp(`\\b${SERVER_ONLY}["']?[ \\t]*[:=][ \\t]*["'\`][A-Za-z0-9+/_\\-=]{16,}["'\`]`)],
  ['value for a server-only variable', new RegExp(`^[ \\t]*(export[ \\t]+)?${SERVER_ONLY}[ \\t]*=[ \\t]*[A-Za-z0-9+/_\\-=]{16,}`)]
]

// Legacy Supabase keys are JWTs; only the decoded payload tells the public anon key from the service-role key.
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g

function hasServiceRoleJwt(line: string): boolean {
  for (const m of line.matchAll(JWT)) {
    try {
      const claims = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')) as unknown
      if (claims && typeof claims === 'object' && (claims as { role?: unknown }).role === 'service_role') return true
    } catch {
      /* not a JWT payload */
    }
  }
  return false
}

/** The rule a file name trips, or null. */
export function pathRule(path: string): string | null {
  for (const [label, rule] of PATH_RULES) if (rule.test(path)) return `path looks like a ${label}`
  return null
}

/** The rule one line of text trips, or null. Never returns the matched text. */
export function contentRule(line: string): string | null {
  for (const [label, rule] of CONTENT_RULES) if (rule.test(line)) return `content matches ${label}`
  if (hasServiceRoleJwt(line)) return 'content holds a Supabase service-role key'
  return null
}

/**
 * Scans the output of `git log -p -m --format=%H <range>`: every added line of every commit (so a secret added and
 * removed again is still found) and every file name touched. One finding per rule, file and commit.
 */
export function scanLog(log: string): Finding[] {
  const found: Finding[] = []
  const seen = new Set<string>()
  const add = (pattern: string, file: string, commit: string): void => {
    const key = `${pattern}\0${file}\0${commit}`
    if (seen.has(key)) return
    seen.add(key)
    found.push({ pattern, file, commit })
  }
  let commit = ''
  let file = ''
  for (const line of log.split(/\r?\n/)) {
    if (/^[0-9a-f]{40}$/.test(line)) {
      commit = line.slice(0, 7)
      file = ''
      continue
    }
    if (line.startsWith('diff --git ')) {
      const at = line.lastIndexOf(' b/')
      file = at >= 0 ? line.slice(at + 3).replace(/^"|"$/g, '') : line.slice('diff --git '.length)
      const p = pathRule(file)
      if (p) add(p, file, commit)
      continue
    }
    if (line.startsWith('+++') || !line.startsWith('+')) continue
    const c = contentRule(line.slice(1))
    if (c) add(c, file || '(unknown file)', commit)
  }
  return found
}

/** One short line per finding, with no value in it. */
export function describeFinding(f: Finding): string {
  return `${f.pattern} in ${f.file}${f.commit ? ` (commit ${f.commit})` : ''}`
}
