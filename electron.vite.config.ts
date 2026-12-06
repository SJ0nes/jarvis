import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { hashHooks } from './src/main/hookIntegrity.ts'

// The installed copy compares its hooks/ with these, fixed when this build was made.
const hookHashes = Object.fromEntries(hashHooks(fileURLToPath(new URL('./hooks', import.meta.url))))

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: { __JARVIS_HOOK_HASHES__: JSON.stringify(hookHashes) },
    build: { rollupOptions: { input: { index: 'src/main/index.ts', sampler: 'src/main/sampler.ts' } } }
  },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: { plugins: [react()] }
})
