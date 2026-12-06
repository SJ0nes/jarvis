import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
// @ts-expect-error plain JavaScript hook script without types
import { actionKey, decide, needsUser, readRules } from '../hooks/guard.mjs'

const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })

test('always-ask commands are refused', () => {
  for (const c of [
    'git push origin main',
    'git -C x push',
    'git -C x push origin main',
    'git push origin stash-fix',
    'git -C stash push origin main',
    'git --git-dir stash push',
    'git -c "a=b stash" push origin main',
    'git push --set-upstream origin stash',
    'git merge feature main',
    'gh repo create jarvis --private',
    'gh pr merge 12',
    'rm -rf build',
    'Remove-Item -Recurse out',
    'cat .env',
    'type "C:\\data\\.env"',
    'type C:\\data\\secrets\\key.txt',
    'npm publish'
  ]) assert.ok(needsUser('Bash', { command: c }), c)
})

test('ordinary work runs', () => {
  for (const c of ['git status', 'git commit -m "push the button"', 'npm test', 'rm out/file.txt', 'git log --oneline', 'gh pr view 3', 'ls .envrc-notes', 'git stash push -u -m x', 'git stash list'])
    assert.equal(needsUser('Bash', { command: c }), null, c)
  assert.equal(needsUser('Edit', { file_path: 'C:/p/src/app.ts' }), null)
})

const chrome = (name: string, input: unknown = {}) => ['mcp__claude-in-chrome__' + name, input] as const

test('browser tools that only look or click run', () => {
  for (const [t, i] of [
    chrome('navigate', { url: 'https://example.com' }), chrome('read_page'), chrome('get_page_text'), chrome('find', { query: 'x' }),
    chrome('tabs_context_mcp'), chrome('tabs_create_mcp'), chrome('list_connected_browsers'), chrome('resize_window', { width: 1, height: 1 }),
    chrome('read_console_messages'), chrome('gif_creator', { action: 'start_recording' }), chrome('gif_creator', { action: 'stop_recording' }), chrome('gif_creator', { action: 'clear' }),
    chrome('navigate', { url: 'http://localhost:3000/a' }), chrome('tabs_create_mcp', { url: 'https://example.com' }),
    ...['Tab', 'escape', 'Esc', 'ArrowDown', 'down', 'PageUp', 'pagedown', 'Home', 'end', 'shift+Tab', 'Left', 'right', 'UP'].map((text) => chrome('computer', { action: 'key', text, repeat: 1, action_summary: 'Moves focus' })),
    chrome('computer', { action: 'key', text: 'Tab', action_summary: 'Moves focus' }),
    chrome('computer', { action: 'left_click', action_summary: 'Opens the Filters menu' }), chrome('computer', { action: 'left_click', action_summary: 'Expands the sidebar' }), chrome('computer', { action: 'left_click', action_summary: 'Switches to the Charts tab' }),
    chrome('computer', { action: 'screenshot' }), chrome('computer', { action: 'left_click', coordinate: [1, 2], action_summary: 'Opens the Filters menu' }),
    chrome('computer', { action: 'scroll' }), chrome('computer', { action: 'key', text: 'Tab', action_summary: 'Moves focus to the next field' }),
    chrome('browser_batch', { actions: [{ name: 'computer', input: { action: 'hover' } }, { name: 'read_page', input: {} }, { name: 'computer', input: { action: 'left_click', action_summary: 'Opens the Reports tab' } }] })
  ]) assert.equal(needsUser(t, i), null, t + JSON.stringify(i))
})

test('browser typing, scripts, risky or unexplained clicks, uploads, unknown actions and batches holding them need the user', () => {
  for (const [t, i] of [
    chrome('form_input', { ref: 'e1', value: 'x' }), chrome('computer', { action: 'type', text: 'hunter2' }), chrome('javascript_tool', { text: '1' }),
    chrome('file_upload', { paths: ['C:/a.txt'] }), chrome('upload_image', {}), chrome('computer', { action: 'left_click_drag' }),
    chrome('computer', {}), chrome('brand_new_tool', {}), chrome('browser_batch', {}),
    chrome('browser_batch', { actions: [{ name: 'read_page', input: {} }, { name: 'computer', input: { action: 'type', text: 'x' } }] }),
    chrome('browser_batch', { actions: [{ tool: 'read_page', input: {} }] }), chrome('browser_batch', { actions: [{ name: 'browser_batch', input: { actions: [] } }] }),
    chrome('browser_batch', { actions: [{ name: 'computer', input: { action: 'left_click', action_summary: 'Deletes the project' } }] }),
    chrome('computer', { action: 'left_click', coordinate: [1, 2] }), chrome('computer', { action: 'key', text: 'Enter', action_summary: '  ' }),
    chrome('computer', { action: 'left_click', action_summary: 'Clicks Upgrade plan' }), chrome('computer', { action: 'double_click', action_summary: 'Submits the order form' }),
    chrome('computer', { action: 'right_click', action_summary: 'Opens the Sign in page' }),
    chrome('browser_batch', { actions: [{ name: 'form_input', input: {} }] }),
    ...['Enter', 'Return', 'ctrl+v', 'ctrl+a', 'alt+Left', 'meta+v', 'cmd+c', 'a', 'A', '1', 'space', 'Tab Tab', 'ctrl+shift+Tab', 'Delete', 'Backspace', 'F5', ''].map((text) => chrome('computer', { action: 'key', text, action_summary: 'Moves focus' })),
    chrome('computer', { action: 'key', text: 'Tab', repeat: 5, action_summary: 'Moves focus' }), chrome('computer', { action: 'key', action_summary: 'Moves focus' }),
    chrome('browser_batch', { actions: [{ name: 'computer', input: { action: 'key', text: 'ctrl+v', action_summary: 'Moves focus' } }] }),
    ...['javascript:alert(1)', 'data:text/html,x', 'file:///C:/a.txt', 'chrome://settings', 'not a url', '', 'ftp://x.com/a'].flatMap((url) => [chrome('navigate', { url }), chrome('tabs_create_mcp', { url }), chrome('browser_batch', { actions: [{ name: 'navigate', input: { url } }] }), chrome('browser_batch', { actions: [{ name: 'tabs_create_mcp', input: { url } }] })]),
    chrome('navigate', {}),
    ...['export', 'download', 'brand_new', undefined].map((action) => chrome('gif_creator', { action })), chrome('gif_creator', { action: 'export', download: true }), chrome('gif_creator', {}),
    ...['Deleting the project', 'Removing the item', 'Sharing the doc', 'Inviting a user', 'Purchasing a plan', 'Subscribing to news', 'Upgrading to Yearly', 'Unsubscribe', 'Upgrade to Yearly', 'Pays the invoice', 'Opens Billing', 'Transfers funds', 'Authorizes the app', 'Withdraws money'].map((action_summary) => chrome('computer', { action: 'left_click', action_summary }))
  ]) assert.ok(needsUser(t, i), t + JSON.stringify(i))
})

test('a browser action is refused with an approval key and runs once approved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-browser-'))
  const file = join(dir, 'approvals.json')
  const ev = { tool_name: 'mcp__claude-in-chrome__computer', tool_input: { action: 'type', text: 'hello' } }
  const no = decide(ev, file, undefined)
  assert.equal(no.allow, false)
  assert.ok(no.message.includes(actionKey(ev.tool_name, ev.tool_input)))
  writeFileSync(file, JSON.stringify([actionKey(ev.tool_name, ev.tool_input)]))
  assert.equal(decide(ev, file, undefined).allow, true)
  assert.equal(decide(ev, file, undefined).allow, false)
})

test('file tools on secrets need the user', () => {
  assert.ok(needsUser('Read', { file_path: 'C:/p/.env' }))
  assert.ok(needsUser('Write', { file_path: 'D:/data/secrets/token.txt' }))
})

test("the user's own rules from their profile apply too", () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-rules-'))
  const file = join(dir, 'rules.json')
  writeFileSync(file, JSON.stringify([
    { reason: 'the live shop database', pattern: 'shop\\.db\\b', kind: 'command' },
    { reason: 'the live shop data', pattern: '[/\\\\]ShopData[/\\\\]', kind: 'path' }
  ]))
  const rules = readRules(file)
  assert.equal(needsUser('Bash', { command: 'sqlite3 shop.db "delete from x"' }, rules), 'the live shop database')
  assert.equal(needsUser('Write', { file_path: 'D:\\ShopData\\orders.csv' }, rules), 'the live shop data')
  assert.equal(needsUser('Bash', { command: 'sqlite3 test.db' }, rules), null)
  writeFileSync(file, '{oops')
  const broken = decide(bash('git status'), undefined, file)
  assert.equal(broken.allow, false)
  assert.equal(broken.message, `Jarvis's rules file ${file} is missing or broken; restart Jarvis.`)
})

test('an approval lets that one identical action through once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-guard-'))
  const file = join(dir, 'approvals.json')
  const ev = bash('git push origin main')
  assert.equal(decide(ev, file).allow, false)
  writeFileSync(file, JSON.stringify([actionKey('Bash', ev.tool_input)]))
  assert.equal(decide(bash('git push origin other'), file).allow, false)
  assert.equal(decide(ev, file).allow, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
  assert.equal(decide(ev, file).allow, false)
})

test('the hook script blocks with exit 2 and allows with exit 0', () => {
  const script = join(import.meta.dirname, '..', 'hooks', 'guard.mjs')
  // The Director's own environment: a session that is itself a lead would be refused a push with a different message.
  const env = { ...process.env }
  delete env.JARVIS_LEAD
  const run = (ev: unknown) => spawnSync(process.execPath, [script], { input: JSON.stringify(ev), encoding: 'utf8', env })
  const blocked = run(bash('git push'))
  assert.equal(blocked.status, 2)
  assert.match(blocked.stderr, /always asks the user/)
  assert.equal(run(bash('git status')).status, 0)
  assert.equal(spawnSync(process.execPath, [script], { input: '{not json', encoding: 'utf8' }).status, 2)
})

test('a read-only vault can be read but never changed', async () => {
  // @ts-expect-error plain JavaScript hook script without types
  const { refused } = await import('../hooks/guard.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ro-'))
  const file = join(dir, 'rules.json')
  writeFileSync(file, JSON.stringify([{ kind: 'readonly', reason: 'The vault D:\\Notes', dir: 'D:\\Notes', except: ['D:\\Notes\\Projects\\Demo app'] }]))
  const rules = readRules(file)
  const no = (tool: string, input: object, cwd = ''): unknown => refused(tool, input, rules, cwd)
  // File tools: reading is fine, writing is not, except in a project folder inside the vault.
  assert.equal(no('Read', { file_path: 'D:\\Notes\\Home.md' }), null)
  assert.ok(no('Write', { file_path: 'D:\\Notes\\Home.md' }))
  assert.ok(no('Edit', { file_path: 'd:/notes/01 Legal/x.md' }))
  assert.equal(no('Edit', { file_path: 'D:\\Notes\\Projects\\Demo app\\app.py' }), null)
  assert.equal(no('Write', { file_path: 'D:\\Notesbook\\x.md' }), null)
  // Shell: reading commands pass; changing commands that name the vault, or run inside it, do not.
  for (const c of ['cat "D:\\Notes\\Home.md"', 'grep -r stock /d/Notes 2>/dev/null', 'ls D:/Notes', 'Get-Content D:\\Notes\\Home.md 2>&1'])
    assert.equal(no('Bash', { command: c }), null, c)
  for (const c of ['rm /d/Notes/Home.md', 'echo hi > "D:\\Notes\\new.md"', 'Remove-Item D:\\Notes\\x.md', 'mv D:/Notes/a.md D:/Notes/b.md', 'cp notes.md /d/Notes/', "sed -i 's/a/b/' D:/Notes/Home.md"])
    assert.ok(no('Bash', { command: c }), c)
  assert.ok(no('Bash', { command: 'git commit -am x' }, 'D:\\Notes'))
  assert.equal(no('Bash', { command: 'git commit -am x' }, 'D:\\Notes\\Projects\\Demo app'), null)
  assert.equal(no('Bash', { command: 'rm "D:\\Notes\\Projects\\Demo app\\out.txt"' }), null)
  // decide() refuses with no approval key, so it cannot be approved.
  const d = decide({ tool_name: 'Write', tool_input: { file_path: 'D:\\Notes\\Home.md' } }, undefined, file)
  assert.equal(d.allow, false)
  assert.doesNotMatch(d.message, /approval key/)
})

test('a click asks when its summary names a risky effect in any form, and ordinary navigation runs', () => {
  const click = (s: string) => needsUser(...chrome('computer', { action: 'left_click', tabId: 1, action_summary: s }))
  for (const s of ['Deleting the project', 'Sharing the report', 'Places the order', 'Posts the comment', 'Clicks Sign-in', 'Clicks Log in', 'Upgrading the plan',
    'Unsubscribes from the list', 'Pays the invoice', 'Trashes the file', 'Submits the form', 'Sends the reply', 'Checks out the cart', 'Registers an account'])
    assert.ok(click(s), s)
  for (const s of ['Opens the Postings tab', 'Sorts by order', 'Opens the registry view', 'Opens the sent folder', 'Opens Payments tab', 'Opens the Orders tab',
    'Opens the Posts tab', 'Makes the chart sharper', 'Opens the Filters menu'])
    assert.equal(click(s), null, s)
})

test('reading network requests asks, since it can expose login tokens', () => {
  assert.ok(needsUser(...chrome('read_network_requests', { tabId: 1 })))
})

test('navigate takes the forms its schema allows: no protocol, back and forward', () => {
  for (const url of ['example.com/pricing', 'www.example.com', 'back', 'forward', 'https://example.com'])
    assert.equal(needsUser(...chrome('navigate', { url, tabId: 1 })), null, url)
  for (const url of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'file:///c:/x', 'chrome://settings'])
    assert.ok(needsUser(...chrome('navigate', { url, tabId: 1 })), url)
})

test('money and commitment phrasings ask', () => {
  const click = (s: string) => needsUser(...chrome('computer', { action: 'left_click', tabId: 1, action_summary: s }))
  for (const s of ['Completes the payment', 'Makes a payment', 'Completes the order', 'Starts the subscription', 'Starts a free trial'])
    assert.ok(click(s), s)
})

test('a script or data URL dressed as host:port still asks, and real host:port runs', () => {
  for (const url of ['javascript:0/alert(1)', 'javascript:1/fetch(1)', 'data:1/html,x', 'java\tscript:1/alert(1)', 'chrome:123', 'x:80'])
    assert.ok(needsUser(...chrome('navigate', { url, tabId: 1 })), url)
  for (const url of ['localhost:3000', 'example.com:8080/x', '127.0.0.1:5173/', 'HTTPS://example.com'])
    assert.equal(needsUser(...chrome('navigate', { url, tabId: 1 })), null, url)
})

// The merge-base fix, old guard against new. [command, refused before, refused now]
const MERGE_BASE_FIX: [string, boolean, boolean][] = [
  // Newly allowed.
  ['git merge-base main HEAD', true, false],
  ['git merge-base --is-ancestor main HEAD && git status', true, false],
  ['git checkout main && git merge-base main feature', true, false],
  ['git status --short; git diff --name-only $(git merge-base main feature) main', true, false],
  // Asks again: every real `git merge` now asks, whatever branch it names (tests/guardMerge.test.ts).
  ['git merge-base main main | xargs git merge', true, true],
  // Unchanged: real merges into main, secrets reads, recursive deletes and the grep false positive.
  ['git merge feature main', true, true],
  ['git checkout main && git merge feature', true, true],
  ['git checkout main && git merge-base feature feature | xargs git merge', true, true],
  ['git merge-base main HEAD && git merge feature main', true, true],
  ['git merge-recursive base -- HEAD main', true, true],
  ['git merge-tree base HEAD main', true, true],
  ['cat .env', true, true],
  // Changed on purpose (27 Nov false refusals, case 4): a grep pattern is not a read of .env.
  ['grep -rn process\\.env src', true, false],
  ['git merge-base main HEAD && rm -rf build', true, true],
  ['git status', false, false]
]

test('the merge-base fix changes only what its fixtures say', () => {
  for (const [c, , now] of MERGE_BASE_FIX) assert.equal(needsUser('Bash', { command: c }) !== null, now, c)
})

test('the same fixtures against the guard as it was before the fix', async (t) => {
  const old = spawnSync('git', ['show', 'f89d178:hooks/guard.mjs'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' })
  if (old.status !== 0) return t.skip('the earlier commit is not in this copy of the repository')
  const file = join(mkdtempSync(join(tmpdir(), 'jarvis-oldguard-')), 'guard.mjs')
  writeFileSync(file, old.stdout)
  const before = await import(pathToFileURL(file).href)
  for (const [c, was] of MERGE_BASE_FIX) assert.equal(before.needsUser('Bash', { command: c }) !== null, was, c)
})

test('more buying phrasings ask', () => {
  const click = (s: string) => needsUser(...chrome('computer', { action: 'left_click', tabId: 1, action_summary: s }))
  for (const s of ['Place your order', 'Order now', 'Place bid', 'Make an offer', 'Donate', 'Pre-order the item', 'Add to cart', 'Continue to payment'])
    assert.ok(click(s), s)
})
