// Live check of the screen with a real Director (spends a little plan usage): start Jarvis from the orb, type one
// message, wait for the spoken reply, and save screenshots. Remote Control stays off. Needs a saved profile.
// Run: npm run build, then node scripts/live-check.mjs <out dir>
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright-core')
const out = process.argv[2]
const app = await _electron.launch({ executablePath: require('electron'), args: [join(import.meta.dirname, '..')], env: { ...process.env, JARVIS_REMOTE: '0', JARVIS_NO_AUTOSTART: '1' } })
const win = await app.firstWindow()
await win.setViewportSize({ width: 1280, height: 820 })
await win.waitForTimeout(1500)
await win.getByRole('button', { name: 'Start Jarvis' }).first().click()
await win.waitForTimeout(2500)
await win.screenshot({ path: join(out, 'live-1-starting.png') })
await win.waitForTimeout(25000)
const box = win.getByPlaceholder('Ask Jarvis anything')
await box.fill('Introduce yourself in one short sentence, without using any tools.')
await box.press('Enter')
const t0 = Date.now()
let line = ''
while (Date.now() - t0 < 120000) {
  await win.waitForTimeout(1000)
  line = (await win.locator('.line').textContent()) ?? ''
  if (line.trim().length > 3 && !line.startsWith('Ready')) break
}
await win.waitForTimeout(1200)
await win.screenshot({ path: join(out, 'live-2-reply.png') })
console.log(`reply after ${Math.round((Date.now() - t0) / 1000)} s: ${line}`)
await win.getByRole('button', { name: 'Conversation' }).click()
await win.waitForTimeout(600)
await win.screenshot({ path: join(out, 'live-3-conversation.png') })
await app.close()
