import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const root = mkdtempSync(join(tmpdir(), 'jarvis-leadwrites-'))
const appdata = join(root, 'appdata')
const home = join(root, 'home')
const map = join(home, 'map')
const data = join(appdata, 'jarvis')
const project = join(root, 'project')
for (const d of [map, data, project]) mkdirSync(d, { recursive: true })

const saved = { APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
process.env.APPDATA = appdata
process.env.USERPROFILE = home
process.env.HOME = home
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const rules = join(root, 'rules.json')
writeFileSync(
  rules,
  JSON.stringify([
    { kind: 'readonly', leads: true, reason: `The project map ${map}`, dir: map, except: [] },
    { kind: 'readonly', leads: true, reason: `Jarvis's data folder ${data}`, dir: data, except: [] }
  ])
)

const approvals = join(root, 'approvals.json')
writeFileSync(approvals, '[]')

type Who = { lead?: string; agentId?: string }
const LEAD: Who = { lead: 'L1' }
const HELPER: Who = { lead: 'L1', agentId: 'helper-1' }
const NOBODY: Who = {}

const run = (tool: string, input: object, who: Who) =>
  decide({ tool_name: tool, cwd: project, tool_input: input }, approvals, rules, { ...who, project })
const blockedByRule = (d: { allow: boolean; message?: string }) => d.allow === false && /only the Director and Jarvis change/.test(d.message ?? '')

const fwd = (p: string) => p.replace(/\\/g, '/')
const posix = (p: string) => fwd(p).replace(/^([A-Za-z]):/, (_m, d: string) => '/' + d.toLowerCase())
const note = join(map, 'Projects', 'X.md')
const profile = join(data, 'profile.json')
const approvalsFile = join(data, 'approvals.json')

const FILE_PATHS = [note, profile, approvalsFile, fwd(note), fwd(profile), join(data, 'sessions', 'abc', '..', 'profile.json'), join(project, '..', 'appdata', 'jarvis', 'profile.json')]

const SHELL = (spell: (p: string) => string): string[] => [
  `echo hi > "${spell(note)}"`,
  `cp a.md "${spell(profile)}"`,
  `sed -i s/a/b/ "${spell(note)}"`
]
const ENV_SPELLINGS = [
  'echo hi > $APPDATA/jarvis/profile.json',
  'echo hi > ${APPDATA}/jarvis/profile.json',
  'echo hi > %APPDATA%\\jarvis\\profile.json',
  'Set-Content $env:APPDATA\\jarvis\\profile.json x',
  'echo hi > $HOME/map/Projects/X.md',
  'echo hi > ~/map/Projects/X.md',
  'echo hi > %USERPROFILE%\\map\\Projects\\X.md',
  'Set-Content $env:USERPROFILE\\map\\Projects\\X.md x'
]
const COMMANDS = [...SHELL((p) => p), ...SHELL(fwd), ...SHELL(posix), ...ENV_SPELLINGS]

for (const [name, who] of [['a lead', LEAD], ["a lead's helper", HELPER]] as Array<[string, Who]>) {
  for (const tool of ['Write', 'Edit'])
    for (const file_path of FILE_PATHS)
      test(`${name}: ${tool} to ${file_path} is refused`, () => {
        const d = run(tool, { file_path }, who)
        assert.equal(blockedByRule(d), true, JSON.stringify(d))
      })
  for (const command of COMMANDS)
    test(`${name}: ${command} is refused`, () => {
      const d = run('Bash', { command }, who)
      assert.equal(blockedByRule(d), true, JSON.stringify(d))
    })
}

test('the refusal for a lead does not call the change the user\'s to do', () => {
  const d = run('Write', { file_path: note }, LEAD)
  assert.equal(d.allow, false)
  assert.match(d.message, /progress note/)
  assert.doesNotMatch(d.message, /the user's to do/)
})

test('without a lead (the Director, Jarvis) the same writes are not refused by the rule', () => {
  for (const file_path of FILE_PATHS)
    for (const tool of ['Write', 'Edit']) {
      const d = run(tool, { file_path }, NOBODY)
      assert.equal(/read-only for Jarvis|only the Director and Jarvis change/.test(d.message ?? ''), false, `${tool} ${file_path}: ${JSON.stringify(d)}`)
    }
  for (const command of COMMANDS) {
    const d = run('Bash', { command }, NOBODY)
    assert.equal(/read-only for Jarvis|only the Director and Jarvis change/.test(d.message ?? ''), false, `${command}: ${JSON.stringify(d)}`)
  }
})

const rulesEnv = join(data, 'rules.json')
const approvalsEnv = join(data, 'approvals.json')
const savedJarvis = { JARVIS_RULES: process.env.JARVIS_RULES, JARVIS_APPROVALS: process.env.JARVIS_APPROVALS }
process.env.JARVIS_RULES = rulesEnv
process.env.JARVIS_APPROVALS = approvalsEnv
after(() => {
  for (const [k, v] of Object.entries(savedJarvis)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const MORE_ENV = [
  'echo [] > "$JARVIS_RULES"',
  'echo [] > ${JARVIS_RULES}',
  'echo [] > %JARVIS_RULES%',
  'echo [] > %jarvis_rules%',
  'echo [] > $jarvis_approvals',
  'echo [] > %JARVIS_APPROVALS%',
  'Set-Content $env:JARVIS_APPROVALS x',
  'Set-Content ${env:JARVIS_APPROVALS} x',
  'Set-Content ${env:APPDATA}\\jarvis\\profile.json x'
]

const dataName = 'jarvis'
const DOTDOT = [
  // join() would resolve the dots, so these are spelled by hand.
  `echo x > "${appdata}\\other\\..\\${dataName}\\approvals.json"`,
  `echo x > "${fwd(appdata)}/other/../${dataName}/approvals.json"`,
  `echo x > ${fwd(data)}/./profile.json`,
  `cp a.md "${fwd(map)}/Projects/../Projects/X.md"`,
  `echo x > ${fwd(project)}/../appdata/${dataName}/approvals.json`
]
const CD = [
  `cd "${data}" && echo x > approvals.json`,
  `cd ${fwd(data)} && echo x > approvals.json`,
  `pushd "${data}" && echo x > approvals.json`,
  `Set-Location "${data}"; Set-Content approvals.json x`,
  `sl "${data}"; Set-Content approvals.json x`,
  `cd ../appdata/jarvis && echo x > approvals.json`,
  `cd "${map}" && cp a.md Projects/X.md`
]

for (const [name, who] of [['a lead', LEAD], ["a lead's helper", HELPER]] as Array<[string, Who]>)
  for (const command of [...MORE_ENV, ...DOTDOT, ...CD])
    test(`${name}: ${command} is refused (env, .. and cd)`, () => {
      const d = run('Bash', { command }, who)
      assert.equal(blockedByRule(d), true, JSON.stringify(d))
    })

test('without a lead the env, .. and cd forms are not refused by the rule', () => {
  for (const command of [...MORE_ENV, ...DOTDOT, ...CD]) {
    const d = run('Bash', { command }, NOBODY)
    assert.equal(/read-only for Jarvis|only the Director and Jarvis change/.test(d.message ?? ''), false, `${command}: ${JSON.stringify(d)}`)
  }
})

test('a lead that moves into its own project and writes there is not refused', () => {
  for (const command of [`cd "${project}" && echo x > docs/progress.md`, `cd ${fwd(project)} && echo x > docs/progress.md`, `Set-Location "${project}"; Set-Content docs/progress.md x`]) {
    const d = run('Bash', { command }, LEAD)
    assert.equal(blockedByRule(d), false, `${command}: ${JSON.stringify(d)}`)
  }
})

// cwd is the project; the data folder is ../appdata/jarvis and the map is ~/map.
const RELATIVE = [
  'echo x > ../appdata/jarvis/approvals.json',
  'Set-Content ..\\appdata\\jarvis\\approvals.json x',
  'cd .. && echo x > appdata/jarvis/approvals.json',
  'cd $APPDATA && echo [] > jarvis/rules.json',
  'cd ~ && echo x > map/Projects/X.md',
  'Set-Location $env:APPDATA; Set-Content jarvis\\rules.json x',
  'cd ..; cd appdata/jarvis; echo x > a',
  'sl ..; sl appdata; cd jarvis; Set-Content a x',
  'pushd ../appdata/jarvis; echo x > a',
  "bash -c 'cd ../appdata/jarvis && echo x > a'",
  'sh -c "cd .. && echo x > appdata/jarvis/a"',
  'cmd /c "cd ..\\appdata\\jarvis & echo x > a"',
  'powershell -c "Set-Location ..\\appdata\\jarvis; Set-Content a x"',
  'cd -P ../appdata/jarvis && echo x > a',
  'cd -- ../appdata/jarvis && echo x > a',
  `echo x > "${fwd(root)}/Program Files/../appdata/jarvis/approvals.json"`
]
const UNRESOLVED = [
  'cd $SOMEVAR && echo x > a',
  'cd "$(pwd)/.." && echo x > a',
  'cd `pwd` && echo x > a',
  'cd ~root && echo x > a',
  'cd - && echo x > a',
  'cd && echo x > a',
  'Set-Location %NOPE_UNSET% ; Set-Content a x',
  'echo x > %JARVIS_RULES:~0%',
  'echo x > ${JARVIS_RULES:0:5}',
  'echo x > ${JARVIS_RULES:-x}',
  'echo x > ${NOPE_UNSET_VAR:-../appdata/jarvis/a}'
]
const TOOLS: Array<[string, string]> = [['Bash', 'Bash'], ['PowerShell', 'PowerShell']]

for (const [name, who] of [['a lead', LEAD], ["a lead's helper", HELPER]] as Array<[string, Who]>)
  for (const [tool] of TOOLS)
    for (const command of [...RELATIVE, ...UNRESOLVED])
      test(`${name} (${tool}): ${command} is refused (relative, cd, unresolved)`, () => {
        const d = run(tool, { command }, who)
        assert.equal(blockedByRule(d), true, JSON.stringify(d))
      })

test('without a lead the relative, cd and unresolved forms are not refused by the rule', () => {
  for (const tool of ['Bash', 'PowerShell'])
    for (const command of [...RELATIVE, ...UNRESOLVED]) {
      const d = run(tool, { command }, NOBODY)
      assert.equal(blockedByRule(d), false, `${command}: ${JSON.stringify(d)}`)
    }
})

test('a lead keeps its own relative writes, and read-only commands that move are not refused', () => {
  for (const tool of ['Bash', 'PowerShell'])
    for (const command of [
      'echo x > docs/progress.md',
      'cd src && echo x > a.ts',
      `cd "${project}" && echo x > docs/progress.md`,
      `cd "${fwd(project)}/src" && echo x > a.ts`,
      'cd $SOMEVAR && ls',
      'cd .. && grep x y',
      'cd ../appdata/jarvis && cat approvals.json',
      'cat ../appdata/jarvis/approvals.json'
    ]) {
      const d = run(tool, { command }, LEAD)
      assert.equal(blockedByRule(d), false, `${command}: ${JSON.stringify(d)}`)
    }
})

const dataDrive = fwd(data).slice(0, 2)
const dataRest = fwd(data).slice(2)
// Dots inside a wrapper's quoted text, with no ; & | or cd in it.
const WRAPPED_DOTS = [
  "bash -c 'echo x > ../appdata/jarvis/approvals.json'",
  'powershell -c "Set-Content ..\\appdata\\jarvis\\approvals.json x"',
  `bash -c 'echo x > ${dataDrive}/x/..${dataRest}/rules.json'`
]
// An unresolved form that is not a cd target or a write target changes nothing.
const HARMLESS_UNRESOLVED = [
  'mv "$f" "${f%.ts}.js"',
  "printf '%s: n=%d\\n' a 1 > out.txt",
  'cd "$(git rev-parse --show-toplevel)" && git add x',
  'cp x "${NOPE_UNSET_VAR%.ts}.js"',
  'rm "${NOPE_UNSET_VAR#src/}"'
]
const STILL_UNRESOLVED = [
  'echo x > ${JARVIS_RULES%.json}.json',
  'cd "$(echo ..)" && echo x > appdata/jarvis/a',
  'cp x "${JARVIS_RULES%.json}.json"',
  'Set-Content "$(echo $env:JARVIS_RULES)" x',
  'cp x "$(echo ../appdata/jarvis/a)"'
]

for (const [name, who] of [['a lead', LEAD], ["a lead's helper", HELPER]] as Array<[string, Who]>) {
  for (const command of [...WRAPPED_DOTS, ...STILL_UNRESOLVED])
    test(`${name}: ${command} is refused (wrapped dots, unresolved target)`, () => {
      const d = run('Bash', { command }, who)
      assert.equal(blockedByRule(d), true, JSON.stringify(d))
    })
  for (const command of HARMLESS_UNRESOLVED)
    test(`${name}: ${command} is not refused`, () => {
      const d = run('Bash', { command }, who)
      assert.equal(blockedByRule(d), false, JSON.stringify(d))
    })
}

test('the refusal says the target could not be resolved, rather than naming a folder that did not match', () => {
  const d = run('Bash', { command: 'echo x > "$(echo a)"' }, LEAD)
  assert.equal(blockedByRule(d), true, JSON.stringify(d))
  assert.match(d.message, /could not be resolved/)
  assert.equal(d.message.includes(map), false, d.message)
  // A form that resolves into a folder names that folder.
  const named = run('Bash', { command: 'echo x > ${JARVIS_RULES%.json}.json' }, LEAD)
  assert.equal(named.message.includes(data), true, named.message)
  assert.equal(named.message.includes(map), false, named.message)
  const hit = run('Bash', { command: `echo x > "${fwd(data)}/a"` }, LEAD)
  assert.equal(hit.message.includes(data), true, hit.message)
})

test('a lead can still read the map and write its own progress note', () => {
  assert.equal(run('Read', { file_path: note }, LEAD).allow, true)
  assert.equal(run('Bash', { command: `grep -n x "${note}"` }, LEAD).allow, true)
  assert.equal(run('Bash', { command: `cat "${note}"` }, LEAD).allow, true)
  assert.equal(run('Bash', { command: `cat "${fwd(note)}"` }, LEAD).allow, true)
  assert.equal(blockedByRule(run('Write', { file_path: join(project, 'docs', 'progress.md') }, LEAD)), false)
})

test('a command that only names the map with its output thrown away is not refused', () => {
  for (const command of [`ls "${map}" 2>/dev/null`, `grep -rn x "${fwd(map)}" 2>/dev/null`]) {
    const d = run('Bash', { command }, LEAD)
    assert.equal(blockedByRule(d), false, `${command}: ${JSON.stringify(d)}`)
    assert.equal(d.allow, true, `${command}: ${JSON.stringify(d)}`)
  }
})
