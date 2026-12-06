// Fails when a tracked file holds something personal: a Windows user folder, an email address, or any word listed
// in the git-ignored `.personal-terms` file (one per line: your name, usernames, project and business names).
// Jarvis is meant to be shared, so everything personal belongs in the user's profile, not the repository.
// Run: node scripts/check-personal.mjs   (part of `npm run check` and the pre-push hook)
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// CHECK_PERSONAL_ROOT (absolute path) checks that folder's tracked files instead of the repo this script sits in, so the
// export can be checked with the source repo's current copy of this script.
const root = process.env.CHECK_PERSONAL_ROOT || join(import.meta.dirname, '..')
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
// PERSONAL_TERMS_FILE (absolute path) replaces <root>/.personal-terms, so an exported copy can be checked against the source's terms.
const termsFile = process.env.PERSONAL_TERMS_FILE || join(root, '.personal-terms')
const terms = existsSync(termsFile)
  ? readFileSync(termsFile, 'utf8').split(/\r?\n/).map((t) => t.trim()).filter((t) => t && !t.startsWith('#'))
  : []

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const rules = [
  ['a Windows user folder', /\b[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|Default\b|<|you\b|\.\.\.)[A-Za-z0-9._-]+/],
  ['an email address', /\b[A-Za-z0-9._%+-]+@(?!example\.(com|org)\b|anthropic\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ...terms.map((t) => [`the personal term "${t}"`, new RegExp(`\\b${escape(t)}\\b`, 'i')])
]

const found = []
for (const f of files) {
  // the path itself (every folder and file name) is checked against the same rules as the contents
  for (const [what, re] of rules) if (re.test(f)) found.push(`${f}: the file path holds ${what}`)
  if (f === 'package-lock.json') continue
  let text
  try {
    text = readFileSync(join(root, f), 'utf8')
  } catch {
    continue
  }
  text.split(/\r?\n/).forEach((line, i) => {
    for (const [what, re] of rules) if (re.test(line)) found.push(`${f}:${i + 1}: ${what}`)
  })
}

if (!terms.length) console.log('check-personal: no .personal-terms file, so only user folders and email addresses were checked.')
if (found.length) {
  console.error(`check-personal: ${found.length} personal detail(s) in tracked files:\n  ${found.slice(0, 200).join('\n  ')}`)
  process.exit(1)
}
console.log(`check-personal: ${files.length} tracked files, nothing personal.`)
