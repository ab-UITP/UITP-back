import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: '.', testMatch: 'e2e.spec.mjs', timeout: 45000, expect: { timeout: 8000 }, workers: 1, retries: 0,
  outputDir: 'artifacts/browser-evidence',
  reporter: [['list'], ['html', { outputFolder: 'artifacts/playwright', open: 'never' }], ['junit', { outputFile: 'artifacts/e2e.xml' }], ['json', { outputFile: 'artifacts/e2e.json' }]],
  use: { baseURL: 'http://127.0.0.1:4189', browserName: 'chromium', channel: 'chrome', headless: true,
    locale: 'ru-RU', viewport: { width: 1440, height: 1000 }, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
})
