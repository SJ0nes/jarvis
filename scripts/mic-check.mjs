// Reproduces push-to-talk without a real microphone: Chromium's fake capture device plays a WAV file as the mic.
// Starts Jarvis's window (not the Director), holds the mic button for a few seconds, and prints what the window
// shows afterwards. Run: npm run build, then node scripts/mic-check.mjs <spoken.wav> [out dir]
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright-core')
const wav = process.argv[2]
const out = process.argv[3]
const app = await _electron.launch({
  executablePath: require('electron'),
  args: [join(import.meta.dirname, '..'), '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`],
  env: { ...process.env, JARVIS_REMOTE: '0', JARVIS_NO_AUTOSTART: '1', JARVIS_MIC_TEST: '1' }
})
const win = await app.firstWindow()
win.on('console', (m) => console.log('[window]', m.type(), m.text()))
await win.waitForTimeout(1500)
const probe = await win.evaluate(async () => {
  // What the old recorder did: a 16 kHz context fed from the microphone stream.
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const ac = new AudioContext({ sampleRate: 16000 })
    ac.createMediaStreamSource(stream)
    stream.getTracks().forEach((t) => t.stop())
    return 'ok'
  } catch (e) {
    return `${e.name}: ${e.message}`
  }
})
console.log('16 kHz context probe:', probe)
const result = await win.evaluate(async () => {
  // The same path the mic button takes, called directly so no Director is needed.
  const t = window.jarvisMicTest
  return t ? await t(4000) : 'no test hook'
})
console.log('result:', JSON.stringify(result))
if (out) await win.screenshot({ path: join(out, 'mic-check.png') })
await app.close()
