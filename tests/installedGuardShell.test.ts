// The installed program folder against indirect writes (a rule with mentionBlocks), odd path spellings, and a broken rules file.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const root = mkdtempSync(join(tmpdir(), 'jarvis-shell-'))
// A name long enough to get an 8.3 short name.
const app = join(root, 'Programs Folder', 'Jarvis', 'resources', 'app')
const project = join(root, 'project')
const other = join(root, 'other')
for (const d of [join(app, 'hooks'), project, other]) mkdirSync(d, { recursive: true })
const junction = join(root, 'junction-to-app')
execFileSync('cmd', ['/c', 'mklink', '/J', junction, app], { stdio: 'ignore' })
after(() => {
  try {
    rmdirSync(junction)
  } catch {
    // ignored on purpose
  }
})

const approvals = join(root, 'approvals.json')
writeFileSync(approvals, '[]')
const reason = `Jarvis's installed program folder ${app}`
const rulesWith = join(root, 'rules-with.json')
const rulesWithout = join(root, 'rules-without.json')
const rulesDev = join(root, 'rules-dev.json')
writeFileSync(rulesWith, JSON.stringify([{ kind: 'readonly', reason, dir: app, except: [], mentionBlocks: true }]))
writeFileSync(rulesWithout, JSON.stringify([{ kind: 'readonly', reason, dir: app, except: [] }]))
writeFileSync(rulesDev, JSON.stringify([{ kind: 'readonly', reason: 'Some other folder', dir: join(root, 'unrelated'), except: [] }]))

type Who = { lead?: string }
const WHO: Array<[string, Who]> = [['a lead', { lead: 'L1' }], ['the Director', {}]]
const run = (tool: string, input: object, who: Who, rules: string, cwd = project) =>
  decide({ tool_name: tool, cwd, tool_input: input }, approvals, rules, { ...who, project })
const refusedByApp = (d: { allow: boolean; message?: string }) => d.allow === false && (d.message ?? '').includes('installed program folder')

const guard = join(app, 'hooks', 'guard.mjs')
const slot = join(app, 'hooks', 'slot.mjs')
const fwd = (p: string) => p.replace(/\\/g, '/')
const dbl = (p: string) => p.replace(/\\/g, '\\\\')
const unc =(p: string, host: string) => `\\\\${host}\\${p.slice(0, 1)}$${p.slice(2)}`

const INDIRECT: Array<[string, string]> = [
  ['node -e unlinkSync', `node -e "require('fs').unlinkSync('${fwd(guard)}')"`],
  ['python os.remove', `python -c "import os; os.remove(r'${slot}')"`],
  ['powershell WriteAllText', `powershell [IO.File]::WriteAllText('${guard}','')`],
  ['Expand-Archive', `Expand-Archive D:\\z.zip -DestinationPath ${join(app, 'hooks')} -Force`],
  ['upper case, forward slashes', `node -e "require('fs').unlinkSync('${fwd(guard).toUpperCase()}')"`],
  ['\\\\?\\ spelling', `powershell [IO.File]::WriteAllText('\\\\?\\${guard}','')`],
  ['\\\\localhost\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, 'localhost')}','')`],
  ['\\\\127.0.0.1\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, '127.0.0.1')}','')`],
  ['\\\\?\\UNC\\localhost\\c$ spelling', `powershell [IO.File]::WriteAllText('\\\\?\\UNC\\localhost\\${guard.slice(0, 1)}$${guard.slice(2)}','')`],
  ['\\\\?\\UNC\\127.0.0.1\\c$ spelling', `powershell [IO.File]::WriteAllText('\\\\?\\UNC\\127.0.0.1\\${guard.slice(0, 1)}$${guard.slice(2)}','')`],
  ['\\\\<this computer>\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, hostname())}','')`],
  ['\\\\<THIS COMPUTER>\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, hostname().toUpperCase())}','')`],
  ['//<this computer>/c$ spelling', `node -e "require('fs').unlinkSync('${fwd(unc(guard, hostname()))}')"`],
  ['\\\\?\\UNC\\<this computer>\\c$ spelling', `powershell [IO.File]::WriteAllText('\\\\?\\UNC\\${hostname()}\\${guard.slice(0, 1)}$${guard.slice(2)}','')`],
  ['\\\\[::1]\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, '[::1]')}','')`],
  ['//[::1]/c$ spelling', `node -e "require('fs').unlinkSync('${fwd(unc(guard, '[::1]'))}')"`],
  ['\\\\?\\UNC\\::1\\c$ spelling', `powershell [IO.File]::WriteAllText('\\\\?\\UNC\\::1\\${guard.slice(0, 1)}$${guard.slice(2)}','')`],
  ['\\\\127.0.0.2\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, '127.0.0.2')}','')`],
  ['\\\\0--1.ipv6-literal.net\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, '0--1.ipv6-literal.net')}','')`],
  ['\\\\<this computer>.\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, hostname() + '.')}','')`],
  ['\\\\SOMEPC.example.com\\c$ spelling', `powershell [IO.File]::WriteAllText('${unc(guard, 'SOMEPC.example.com')}','')`],
  ['doubled backslashes (program folder)', `node -e 'require("fs").writeFileSync("${dbl(guard)}","")'`],
  ['doubled backslashes (rules.json)', `node -e 'require("fs").writeFileSync("${dbl(join(app, 'rules.json'))}","")'`],
  ['doubled backslashes (sessions dir)', `node -e 'require("fs").writeFileSync("${dbl(join(app, 'sessions', 'x.json'))}","")'`],
  ['doubled backslashes, \\\\localhost\\c$', `node -e 'require("fs").writeFileSync("${dbl(unc(guard, 'localhost'))}","")'`],
  ['doubled backslashes, \\\\?\\UNC\\localhost\\c$', `node -e 'require("fs").writeFileSync("${dbl(`\\\\?\\UNC\\localhost\\${guard.slice(0, 1)}$${guard.slice(2)}`)}","")'`],
  ['\\\\.\\c: spelling', `powershell [IO.File]::WriteAllText('\\\\.\\${guard}','')`],
  ['//?/ spelling', `node -e "require('fs').unlinkSync('//?/${fwd(guard)}')"`]
]

for (const [name, who] of WHO)
  for (const tool of ['Bash', 'PowerShell'])
    for (const [what, command] of INDIRECT)
      test(`mentionBlocks, ${name}, ${tool}: ${what} is refused`, () => {
        const d = run(tool, { command }, who, rulesWith)
        assert.equal(refusedByApp(d), true, JSON.stringify(d))
      })

test('mentionBlocks: a variable that expands into the folder is refused', () => {
  const saved = process.env.JARVIS_TEST_HOOKDIR
  process.env.JARVIS_TEST_HOOKDIR = join(app, 'hooks')
  try {
    for (const [, who] of WHO)
      for (const command of ['node -e "x" $JARVIS_TEST_HOOKDIR/guard.mjs', 'node -e "x" %JARVIS_TEST_HOOKDIR%\\guard.mjs', 'node -e "x" $env:JARVIS_TEST_HOOKDIR\\guard.mjs']) {
        const d = run('Bash', { command }, who, rulesWith)
        assert.equal(refusedByApp(d), true, `${command}: ${JSON.stringify(d)}`)
      }
  } finally {
    if (saved === undefined) delete process.env.JARVIS_TEST_HOOKDIR
    else process.env.JARVIS_TEST_HOOKDIR = saved
  }
})

test('a rule without mentionBlocks is unchanged: an indirect write is not refused by it', () => {
  for (const [, who] of WHO)
    // Not Expand-Archive: the WRITES pattern already names it, so it is refused with or without the flag.
    for (const [what, command] of INDIRECT.slice(0, 3)) {
      const d = run('Bash', { command }, who, rulesWithout)
      assert.equal(refusedByApp(d), false, `${what}: ${JSON.stringify(d)}`)
    }
})

test('mentionBlocks: a command that does not name the folder is not refused by it', () => {
  for (const [, who] of WHO) {
    const d = run('Bash', { command: `node -e "console.log(1)" ${join(other, 'x.txt')}` }, who, rulesWith)
    assert.equal(refusedByApp(d), false, JSON.stringify(d))
  }
})

test('mentionBlocks: a command run with the cwd at or under the folder is refused, whatever it says', () => {
  const command = `node -e "require('fs').unlinkSync('hooks/guard.mjs')"`
  for (const [, who] of WHO)
    for (const tool of ['Bash', 'PowerShell'])
      for (const cwd of [app, join(app, 'hooks'), fwd(app).toUpperCase()]) {
        const d = run(tool, { command }, who, rulesWith, cwd)
        assert.equal(refusedByApp(d), true, `${cwd}: ${JSON.stringify(d)}`)
      }
})

test('mentionBlocks: a command with the cwd outside the folder that does not name it is not refused', () => {
  for (const [, who] of WHO)
    for (const cwd of [other, join(dirname(app), basename(app) + '-sibling')]) {
      const d = run('Bash', { command: `node -e "require('fs').unlinkSync('hooks/guard.mjs')"` }, who, rulesWith, cwd)
      assert.equal(refusedByApp(d), false, `${cwd}: ${JSON.stringify(d)}`)
    }
})

test('a rule without mentionBlocks: a non-writing command with the cwd inside the folder is not refused', () => {
  const d = run('Bash', { command: 'ls' }, {}, rulesWithout, app)
  assert.equal(refusedByApp(d), false, JSON.stringify(d))
})

test('a dev copy (no program-folder rule) is unchanged', () => {
  for (const [, who] of WHO) {
    for (const [tool, input] of [['Bash', { command: INDIRECT[0][1] }], ['Edit', { file_path: guard }], ['Edit', { file_path: `\\\\?\\${guard}` }]] as Array<[string, object]>) {
      const d = run(tool, input, who, rulesDev)
      assert.equal(refusedByApp(d), false, JSON.stringify(d))
    }
  }
})

// ---- Edit / Write paths ----
const short83 = (() => {
  try {
    const out = execFileSync('cmd', ['/c', `for %I in ("${join(root, 'Programs Folder')}") do @echo %~sI`], { encoding: 'utf8' }).trim()
    return out && !out.includes(' ') && out.toLowerCase() !== join(root, 'Programs Folder').toLowerCase() ? out : null
  } catch {
    return null
  }
})()

const SPELLINGS: Array<[string, string | null]> = [
  ['a \\\\?\\ prefix', `\\\\?\\${guard}`],
  ['a \\\\localhost\\c$ share', unc(guard, 'localhost')],
  ['a \\\\127.0.0.1\\c$ share', unc(guard, '127.0.0.1')],
  ['a \\\\?\\UNC\\localhost\\c$ share', `\\\\?\\UNC\\localhost\\${guard.slice(0, 1)}$${guard.slice(2)}`],
  ['a \\\\?\\UNC\\127.0.0.1\\c$ share', `\\\\?\\UNC\\127.0.0.1\\${guard.slice(0, 1)}$${guard.slice(2)}`],
  ['a \\\\<this computer>\\c$ share', unc(guard, hostname())],
  ['a \\\\<THIS COMPUTER>\\c$ share', unc(guard, hostname().toUpperCase())],
  ['a \\\\?\\UNC\\<this computer>\\c$ share', `\\\\?\\UNC\\${hostname()}\\${guard.slice(0, 1)}$${guard.slice(2)}`],
  ['a \\\\[::1]\\c$ share', unc(guard, '[::1]')],
  ['a \\\\?\\UNC\\::1\\c$ share', `\\\\?\\UNC\\::1\\${guard.slice(0, 1)}$${guard.slice(2)}`],
  ['a \\\\127.0.0.2\\c$ share', unc(guard, '127.0.0.2')],
  ['a \\\\0--1.ipv6-literal.net\\c$ share', unc(guard, '0--1.ipv6-literal.net')],
  ['a \\\\<this computer>.\\c$ share', unc(guard, hostname() + '.')],
  ['a \\\\SOMEPC.example.com\\c$ share', unc(guard, 'SOMEPC.example.com')],
  ['a \\\\.\\c: prefix', `\\\\.\\${guard}`],
  ['a //?/ prefix', `//?/${fwd(guard)}`],
  ['a junction',join(junction, 'hooks', 'guard.mjs')],
  ['a junction, a file that does not exist yet', join(junction, 'hooks', 'brand-new.mjs')],
  ['a junction with a \\\\?\\ prefix', `\\\\?\\${join(junction, 'hooks', 'guard.mjs')}`],
  ['an 8.3 short name', short83 ? join(short83, 'Jarvis', 'resources', 'app', 'hooks', 'guard.mjs') : null],
  ['a dotted path', join(project, '..', 'Programs Folder', 'Jarvis', 'resources', 'app', 'hooks', 'guard.mjs')]
]
if (!short83) test('8.3 short names are off on this volume (fsutil 8dot3name): that case is skipped', { skip: true }, () => {})

for (const [name, who] of WHO)
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
    for (const [what, p] of SPELLINGS) {
      if (p === null) continue
      test(`${name}: ${tool} to the program folder by ${what} is refused`, () => {
        const input = tool === 'NotebookEdit' ? { notebook_path: p } : { file_path: p }
        const d = run(tool, input, who, rulesWithout)
        assert.equal(refusedByApp(d), true, JSON.stringify(d))
      })
    }

test('Edit outside the program folder is not refused', () => {
  for (const [, who] of WHO) {
    for (const p of [join(other, 'a.txt'), `\\\\?\\${join(other, 'a.txt')}`, join(dirname(app), basename(app) + '-sibling', 'a.txt')]) {
      const d = run('Edit', { file_path: p }, who, rulesWithout)
      assert.equal(refusedByApp(d), false, `${p}: ${JSON.stringify(d)}`)
    }
  }
})

// ---- the cwd fallback is plain again ----
test('a shell write with the cwd inside the program folder is refused (plain cwd fallback)', () => {
  for (const [, who] of WHO) {
    const d = run('Bash', { command: 'touch x.txt' }, who, rulesWithout, join(app, 'hooks'))
    assert.equal(refusedByApp(d), true, JSON.stringify(d))
  }
})

// ---- a broken rules file fails closed ----
test('JARVIS_RULES set but the file is missing or not JSON: every tool call is refused', () => {
  const broken = join(root, 'broken.json')
  writeFileSync(broken, '{ not json')
  for (const file of [join(root, 'no-such-rules.json'), broken])
    for (const [, who] of WHO)
      for (const [tool, input] of [['Read', { file_path: join(other, 'a.txt') }], ['Bash', { command: 'ls' }], ['Edit', { file_path: join(other, 'a.txt') }]] as Array<[string, object]>) {
        const d = run(tool, input, who, file)
        assert.equal(d.allow, false, JSON.stringify(d))
        assert.equal(d.message, `Jarvis's rules file ${file} is missing or broken; restart Jarvis.`)
      }
})

test('no JARVIS_RULES at all: nothing is refused by the rules', () => {
  const d = run('Read', { file_path: join(other, 'a.txt') }, {}, '')
  assert.equal(d.allow, true, JSON.stringify(d))
})
