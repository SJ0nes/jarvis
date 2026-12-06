// Closing check (spends a little plan usage): starts Jarvis and its Director, then closes the window the way the
// title bar's X does, normally and in full screen, and reports any error the main process throws while shutting
// down. Needs a saved profile; Remote Control stays off. Run: npm run build, then node scripts/close-check.mjs
import { createRequire } from 'node:module'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { _electron } = require('playwright-core')

for (const full of [false, true]) {
  const errFile = join(tmpdir(), `jarvis-close-${Date.now()}.txt`)
  const app = await _electron.launch({ executablePath: require('electron'), args: [join(import.meta.dirname, '..')], env: { ...process.env, JARVIS_REMOTE: '0', JARVIS_NO_AUTOSTART: '1' } })
  const page = await app.firstWindow()
  await page.waitForTimeout(1500)
  // Record any uncaught error in the main process instead of letting Electron show its dialog.
  await app.evaluate((_, file) => {
    process.on('uncaughtException', (e) => require('node:fs').appendFileSync(file, `${e.name}: ${e.message}\n`))
  }, errFile)
  await page.getByRole('button', { name: 'Start Jarvis' }).first().click()
  await page.waitForTimeout(20000)
  if (full) await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(true))
  await page.waitForTimeout(1500)
  const proc = app.process()
  const exited = new Promise((r) => proc.once('exit', (code) => r(code)))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('still running after 30 s'), 30000))])
  const errors = existsSync(errFile) ? readFileSync(errFile, 'utf8').trim() : ''
  rmSync(errFile, { force: true })
  console.log(`${full ? 'full screen' : 'window'}: exit ${code}; errors: ${errors || 'none'}`)
  if (code === 'still running after 30 s') proc.kill()
}
