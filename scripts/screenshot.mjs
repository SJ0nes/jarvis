// Opens the built app with Playwright and saves screenshots of the main screen states, without starting the
// Director. Run: npm run build, then node scripts/screenshot.mjs <out dir> [user data dir]
// With an empty user data dir the app shows first-run setup (set SHOT_SETUP_ONLY=1 to take just that).
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright-core')
const electronPath = require('electron')
const out = process.argv[2]
const userData = process.argv[3]
const repo = join(import.meta.dirname, '..')

const app = await _electron.launch({
  executablePath: electronPath,
  args: [repo, '--use-fake-device-for-media-stream'],
  env: { ...process.env, JARVIS_REMOTE: '0', JARVIS_NO_AUTOSTART: '1', ...(userData ? { JARVIS_USER_DATA: userData } : {}) }
})
const win = await app.firstWindow()
await win.setViewportSize({ width: 1280, height: 820 })
await win.waitForTimeout(2500)
await win.screenshot({ path: join(out, 'jarvis-1-home.png') })
if (!process.env.SHOT_SETUP_ONLY) {
  for (const [label, file] of [['Sessions', 'jarvis-2-sessions.png'], ['Plan limits', 'jarvis-3-limits.png'], ['Settings', 'jarvis-5-settings.png']]) {
    await win.getByRole('button', { name: label, exact: true }).click()
    await win.waitForTimeout(600)
    await win.screenshot({ path: join(out, file) })
    await win.getByRole('button', { name: 'Close' }).click()
  }
  await win.getByRole('button', { name: 'Open the conversation' }).click()
  await win.waitForTimeout(900)
  await win.screenshot({ path: join(out, 'jarvis-6-conversation.png') })
  await win.getByRole('button', { name: 'Close the conversation' }).first().click()
  await win.waitForTimeout(700)
  await win.setViewportSize({ width: 390, height: 844 })
  await win.waitForTimeout(800)
  await win.screenshot({ path: join(out, 'jarvis-4-phone.png') })
}
await app.close()
console.log('saved to', out)
