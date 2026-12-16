import { defineConfig } from '@playwright/test'
import { fileURLToPath } from 'node:url'
export default defineConfig({
  testDir: '.', testMatch: 'frontend-regressions.spec.mjs', workers: 1, retries: 0,
  timeout: 30000, expect: { timeout: 8000 },
  outputDir: 'artifacts/frontend-regressions-evidence',
  reporter: [['list'], ['html', { outputFolder: 'artifacts/frontend-regressions-report', open: 'never' }], ['json', { outputFile: 'artifacts/frontend-regressions.json' }]],
  use: { baseURL: 'http://127.0.0.1:4191', channel: 'chrome', headless: true, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4191 --strictPort',
    cwd: fileURLToPath(new URL('../../UITP-front', import.meta.url)),
    url: 'http://127.0.0.1:4191', reuseExistingServer: false, timeout: 30000,
  },
})
