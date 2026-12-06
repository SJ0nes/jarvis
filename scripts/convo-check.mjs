// Checks hands-free listening without a real microphone: Chromium's fake capture device loops a WAV (speech, then
// silence) as the mic, and the window's conversation listener should hear one turn per loop.
// Run: npm run build, then node scripts/convo-check.mjs <speech-then-silence.wav>
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright-core')
const app = await _electron.launch({
  executablePath: require('electron'),
  args: [join(import.meta.dirname, '..'), '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${process.argv[2]}`],
  env: { ...process.env, JARVIS_REMOTE: '0', JARVIS_NO_AUTOSTART: '1' }
})
const win = await app.firstWindow()
await win.waitForTimeout(1500)
await win.getByRole('button', { name: 'Settings' }).click()
await win.waitForTimeout(500)
const heard = await win.evaluate(async () => window.jarvisConvoTest(9000))
console.log('turns heard:', JSON.stringify(heard))
await app.close()
