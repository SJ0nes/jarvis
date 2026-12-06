// Opening and closing apps by voice. The exec, open and wait functions are stand-ins: no program is started or closed.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appCommands, readApps, type AppDeps, type AppEntry, type Opener } from '../src/main/appControl.ts'
import { matchCommand } from '../src/main/voiceCommands.ts'

const DIR = mkdtempSync(join(tmpdir(), 'jarvis-app-'))
after(() => rmSync(DIR, { recursive: true, force: true }))
const EXE = join(DIR, 'demo.exe')
const SCRIPT = join(DIR, 'run.bat')
const OTHER_LINK = join(DIR, 'other.lnk')
const EXE_FOLDER = join(DIR, 'folder.exe')
for (const f of [EXE, SCRIPT, OTHER_LINK]) writeFileSync(f, '')
mkdirSync(EXE_FOLDER)
const DEMO: AppEntry = { name: 'Demo App', aliases: ['demo'], open: EXE, process: 'demo.exe' }
const ROW = '"Demo.exe","4321","Console","1","12,000 K"\r\n'
const NONE = 'INFO: No tasks are running which match the specified criteria.\r\n'

/** `looks` are what tasklist answers in turn (the last repeats); null = tasklist fails. */
function stand(looks: (string | null)[] = [NONE], over: Partial<AppDeps> = {}) {
  const calls: [string, string[]][] = []
  const opened: string[] = []
  let waited = 0
  let clock = 0
  const deps: AppDeps = {
    now: () => clock,
    exec: async (file, args) => {
      calls.push([file, args])
      if (file === 'taskkill') return { failed: true, stdout: '' }
      const look = looks.length > 1 ? looks.shift()! : looks[0]
      return look === null ? { failed: true, stdout: '' } : { failed: false, stdout: look }
    },
    opener: {
      path: async (p) => (opened.push(p), ''),
      url: async (u) => void opened.push(u)
    },
    sleep: async (ms) => {
      waited += ms
      clock += ms
    },
    ...over
  }
  return { deps, calls, opened, waited: () => waited, pass: (ms: number) => void (clock += ms), kills: () => calls.filter(([f]) => f === 'taskkill') }
}

const run = (apps: AppEntry[], deps: AppDeps, text: string) => matchCommand(appCommands(apps, deps), text)!.run()

test('open, start, launch, close, quit and exit take a name or an alias, and nothing else', () => {
  const commands = appCommands([DEMO], stand().deps)
  for (const v of ['open', 'start', 'launch']) for (const n of ['demo app', 'demo']) assert.equal(matchCommand(commands, `${v} ${n}`)?.id, 'open-app', `${v} ${n}`)
  for (const v of ['close', 'quit', 'exit']) for (const n of ['demo app', 'demo']) assert.equal(matchCommand(commands, `${v} ${n}`)?.id, 'close-app', `${v} ${n}`)
  const hit = matchCommand(commands, 'Hey Jarvis, can you open Demo App please?')!
  assert.deepEqual([hit.app, hit.effect], ['Demo App', 'change'])
  for (const t of ['open demo and play something', 'should i close demo', 'open the demo', 'open demos', 'open something else', 'close everything', 'open', 'dont open demo', 'open demo app now', `open ${EXE}`]) {
    assert.equal(matchCommand(commands, t), null, t)
  }
})

test('a spoken name shared by two apps matches neither', () => {
  const commands = appCommands([DEMO, { name: 'Other', aliases: ['DEMO'], open: EXE }], stand().deps)
  assert.equal(matchCommand(commands, 'open demo'), null)
  assert.equal(matchCommand(commands, 'close demo'), null)
  assert.equal(matchCommand(commands, 'open demo app')?.app, 'Demo App')
  assert.equal(matchCommand(commands, 'open other')?.app, 'Other')
})

test('bad entries are skipped with one reason given, and good ones kept', () => {
  const script = join(DIR, 'run.ps1')
  writeFileSync(script, '')
  const good = [
    DEMO,
    { name: 'Link', open: 'C:\\Program Files\\Demo\\Demo.lnk' },
    { name: 'Folder', open: DIR },
    { name: 'Site', open: 'https://example.com/a?b=1' },
    { name: 'Plain site', open: 'http://localhost:3000' },
    { name: 'Capitals', open: EXE.replace(/\\/g, '/').replace(/exe$/, 'EXE'), process: 'TOOL (x86)+.EXE' }
  ]
  const bad: unknown[] = [
    null, 'demo', {}, { name: '', open: EXE }, { name: '?!', open: EXE }, { name: 'A', open: 5 }, { name: 'A', open: EXE, aliases: 'a' }, { name: 'A', open: EXE, aliases: [1] },
    { name: 'A', open: EXE, process: 'demo' }, { name: 'A', open: EXE, process: '*.exe' }, { name: 'A', open: EXE, process: 'a\\b.exe' }, { name: 'A', open: EXE, process: ' explorer.exe' }, { name: 'A', open: EXE, process: 7 },
    ...['-demo.exe', '.demo.exe', '(x).exe', '.exe'].map((process) => ({ name: 'A', open: EXE, process })),
    ...[join(DIR, 'missing.exe'), EXE_FOLDER, script,'C:\\a\\run.bat', 'C:\\a\\run.cmd', 'C:\\a\\run.vbs', `${EXE} --flag`, `"${EXE}"`, `${EXE}.`, 'C:\\a\\notes.txt:x.exe', 'demo.exe', '.\\demo.exe', '\\demo.exe', 'C:demo.exe',
      '\\\\server\\share\\demo.exe', '//server/share/demo.exe', '\\\\?\\C:\\demo.exe', 'C:\\no\\such\\folder', 'file:///C:/demo.exe', 'ms-settings:display', 'javascript:alert(1)', 'ftp://example.com', 'https:example.com',
      'https://', 'https://example.com/a b', '%ProgramFiles%\\Demo\\demo.exe', 'C:\\a\\demo.exe\nC:\\b.bat'].map((open) => ({ name: 'A', open }))
  ]
  const why: string[] = []
  assert.deepEqual(readApps([...good, ...bad], (w) => void why.push(w)), good)
  assert.equal(why.length, 1)
  assert.equal(why[0].split('; ').length, bad.length)

  for (const raw of ['demo', {}, 3]) {
    const said: string[] = []
    assert.deepEqual(readApps(raw, (w) => void said.push(w)), [])
    assert.equal(said.length, 1)
  }
  assert.deepEqual(readApps(undefined, () => assert.fail('nothing to warn about')), [])
})

test('an entry keeps its changes block as written, for appChanges.ts to check', () => {
  const changes = { url: 'http://127.0.0.1:3000/x', header: 'x-a' }
  const kept = readApps([{ name: 'Desk', open: 'http://localhost:3000', changes }], () => assert.fail('nothing to warn about'))
  assert.deepEqual(kept[0].changes, changes)
})

test('open: says it is open once seen, and only profile values reach exec and open', async () => {
  const s = stand([NONE, NONE, ROW])
  assert.deepEqual(await run([DEMO], s.deps, 'Hey Jarvis, launch demo please'), { say: 'Demo App is open.', result: 'ok' })
  assert.deepEqual(s.opened, [EXE])
  assert.deepEqual(s.calls[0], ['tasklist', ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq demo.exe']])
  assert.equal(s.calls.length, 3)
  assert.ok(s.calls.every((c) => JSON.stringify(c) === JSON.stringify(s.calls[0])))
  assert.equal(s.waited(), 1000)
})

test('open: not seen yet, no process name, no process list, and failures', async () => {
  const unseen = stand([NONE])
  assert.deepEqual(await run([DEMO], unseen.deps, 'open demo'), { say: "I started Demo App but I don't see it running yet.", result: 'not-seen' })
  assert.equal(unseen.waited(), 8000)

  const noList = stand([null])
  assert.deepEqual(await run([DEMO], noList.deps, 'open demo'), { say: 'I started Demo App. Whether it is running is not available: the process list could not be read.', result: 'not-available' })
  assert.equal((await run([DEMO], stand(['']).deps, 'open demo')).result, 'not-available')

  const site = stand()
  assert.deepEqual(await run([{ name: 'Site', open: 'https://example.com/' }], site.deps, 'open site'), { say: 'Opening Site.', result: 'ok' })
  assert.deepEqual([site.opened, site.calls], [['https://example.com/'], []])

  const slashes = stand()
  await run([{ name: 'Tool', open: EXE.replace(/\\/g, '/') }], slashes.deps, 'open tool')
  assert.deepEqual(slashes.opened, [EXE])

  // The address opened is the one the URL parser read, not the text as written.
  const parsed = stand()
  await run([{ name: 'Site', open: 'HTTPS://Example.COM' }], parsed.deps, 'open site')
  assert.deepEqual(parsed.opened, ['https://example.com/'])

  const refused = stand([NONE], { opener: { path: async () => 'Failed to open path', url: async () => Promise.reject(new Error('no')) } })
  assert.deepEqual(await run([DEMO], refused.deps, 'open demo'), { say: "I couldn't open Demo App.", result: 'open-failed' })
  assert.equal((await run([{ name: 'Site', open: 'https://example.com/' }], refused.deps, 'open site')).say, "I couldn't open Site.")
  assert.equal(refused.calls.length, 0)
  assert.equal((await run([DEMO], stand([NONE], { opener: null }).deps, 'open demo')).say, "I couldn't open Demo App.")

  // The target is checked again when used, whatever was loaded.
  const script = stand()
  assert.equal((await run([{ name: 'Bad', open: 'C:\\a\\run.bat' }], script.deps, 'open bad')).result, 'refused')
  assert.deepEqual(script.opened, [])
})

test('a shortcut opens only when what it points at could be listed itself, with no arguments', async () => {
  const link = join(DIR, 'app.lnk')
  const app: AppEntry = { name: 'Link', open: link }
  const withReader = (shortcut?: Opener['shortcut']) => {
    const opened: string[] = []
    return { opened, deps: stand([NONE], { opener: { path: async (p) => (opened.push(p), ''), url: async () => {}, shortcut } }).deps }
  }
  for (const found of [{ target: EXE, args: '' }, { target: EXE }, { target: DIR, args: '' }]) {
    const read: string[] = []
    const s = withReader((p) => (read.push(p), found))
    assert.deepEqual(await run([app], s.deps, 'open link'), { say: 'Opening Link.', result: 'ok' }, found.target)
    assert.deepEqual([read, s.opened], [[link], [link]])
  }
  const bad: (Opener['shortcut'] | undefined)[] = [
    undefined,
    () => {
      throw new Error('unreadable')
    },
    () => ({ target: EXE, args: '/c something' }),
    ...['', SCRIPT, OTHER_LINK, EXE_FOLDER, join(DIR, 'missing.exe'), join(DIR, 'missing'), '\\\\server\\share\\demo.exe', 'https://example.com/', 'demo.exe'].map((target) => () => ({ target, args: '' }))
  ]
  for (const [i, shortcut] of bad.entries()) {
    const s = withReader(shortcut)
    assert.deepEqual(await run([app], s.deps, 'open link'), { say: "I couldn't open Link.", result: 'refused' }, `case ${i}`)
    assert.deepEqual(s.opened, [])
  }
})

test('the wait for an app is measured by the clock, however slow each look is', async () => {
  const s = stand([NONE])
  const exec = s.deps.exec
  const slow: AppDeps = { ...s.deps, exec: async (file, args) => (s.pass(3000), exec(file, args)) }
  assert.equal((await run([DEMO], slow, 'open demo')).result, 'not-seen')
  assert.equal(s.calls.length, 3)
})

test('close: asks without force and judges by looking again', async () => {
  const s = stand([ROW, ROW, NONE])
  assert.deepEqual(await run([DEMO], s.deps, 'quit demo app'), { say: 'Demo App is closed.', result: 'ok' })
  assert.deepEqual(s.kills(), [['taskkill', ['/IM', 'demo.exe']]])
  assert.deepEqual(s.opened, [])

  const stays = stand([ROW])
  assert.deepEqual(await run([DEMO], stays.deps, 'close demo'), { say: 'I asked Demo App to close but it is still running; it may be waiting on you.', result: 'still-running' })
  assert.equal(stays.waited(), 5000)
  assert.equal(stays.kills().length, 1)

  const gone = stand([NONE])
  assert.deepEqual(await run([DEMO], gone.deps, 'close demo'), { say: 'Demo App was not running.', result: 'not-running' })
  assert.equal(gone.kills().length, 0)

  const noList = stand([null])
  assert.deepEqual(await run([DEMO], noList.deps, 'close demo'), { say: "I didn't close Demo App: whether it is running is not available: the process list could not be read.", result: 'not-available' })
  assert.equal(noList.kills().length, 0)

  assert.deepEqual(await run([DEMO], stand([ROW, null]).deps, 'close demo'), { say: 'I asked Demo App to close. Whether it did is not available: the process list could not be read.', result: 'not-available' })
})

test('close: needs a process name, and never one of the protected ones', async () => {
  const s = stand([ROW])
  assert.deepEqual(await run([{ name: 'Site', open: 'https://example.com/' }], s.deps, 'close site'), { say: "I can't close Site: no process name in your app list.", result: 'no-process' })
  const protectedNames = ['explorer', 'claude', 'node', 'electron', 'jarvis', 'cmd', 'powershell', 'pwsh', 'bash', 'conhost', 'windowsterminal', 'openconsole', 'svchost', 'winlogon', 'csrss', 'lsass', 'services', 'wininit', 'dwm', 'taskmgr', 'sihost', 'smss', 'fontdrvhost', 'ctfmon', 'spoolsv', 'ShellExperienceHost', 'StartMenuExperienceHost', 'SearchHost', 'msedgewebview2']
  for (const p of protectedNames) {
    for (const process of [`${p}.exe`, `${p.toUpperCase()}.EXE`]) {
      assert.deepEqual(await run([{ name: 'Thing', open: EXE, process }], s.deps, 'close thing'), { say: "I won't close Thing: Jarvis never closes that process.", result: 'refused' }, process)
    }
  }
  assert.deepEqual(s.calls, [])
})
