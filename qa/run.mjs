// Runs against disposable localhost QA services only. Failing regressions remain failures.
import { spawn } from 'node:child_process'
import { mkdirSync, createWriteStream, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const front = path.resolve(process.env.UITP_FRONT_DIR ?? path.join(root, '../UITP-front'))
const artifacts = path.join(root, 'qa/artifacts')
mkdirSync(artifacts, { recursive: true })
const junit = name => ['--test-reporter=spec', `--test-reporter-destination=${path.join(artifacts, `${name}.log`)}`, '--test-reporter=junit', `--test-reporter-destination=${path.join(artifacts, `${name}.xml`)}`]
const suites = {
  unit: { cwd: 'server', args: ['--test', ...junit('backend-unit'), 'test/engine.test.mjs', 'test/http-passwords.test.mjs'] },
  api: { cwd: 'server', args: ['--test', ...junit('backend-api'), 'test/api.test.mjs'] },
  smoke: { cwd: 'server', args: ['test/smoke.mjs'], env: { API: 'http://127.0.0.1:3190', PGDATABASE: 'cardgame_timeout', PHASE_DEADLINE_SECONDS: '2', PRESENCE_WINDOW_MS: '1000' } },
  frontend: { cwd: front, args: ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.qa.config.ts'] },
  'frontend-regressions': { cwd: 'qa', args: ['node_modules/@playwright/test/cli.js', 'test', '--config=frontend-regressions.config.mjs'] },
  types: { cwd: front, args: ['node_modules/vue-tsc/bin/vue-tsc.js', '--noEmit'] },
  'qa-types': { cwd: front, args: ['node_modules/vue-tsc/bin/vue-tsc.js', '--noEmit', '-p', 'tsconfig.qa.json'] },
  lint: { cwd: front, args: ['node_modules/eslint/bin/eslint.js', 'src'] },
  build: { cwd: front, args: [path.join(root, 'qa/build.mjs')] },
  e2e: { cwd: 'qa', args: ['node_modules/@playwright/test/cli.js', 'test', '--config=playwright.config.mjs'] },
  load: { args: ['qa/load.mjs'] },
  report: { args: ['qa/report.mjs'] },
}
const selected = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(suites)
if (selected.some(name => !suites[name])) throw new Error('Unknown QA suite')
const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: '55439', PGUSER: 'cardgame', PGPASSWORD: 'cardgame', PGDATABASE: 'cardgame', QA_ARTIFACTS_DIR: artifacts, UITP_FRONT_DIR: front }
let services
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function stop() {
  if (!services) return
  const child = services; services = undefined
  child.send('qa-stop')
  await new Promise(resolve => child.once('exit', resolve))
  await sleep(900)
}
async function run(args, cwd, options = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd, windowsHide: true, env: { ...env, ...options.env }, stdio: options.log ? ['ignore', 'pipe', 'pipe'] : 'inherit' })
    if (options.log) { child.stdout.pipe(options.log, { end: false }); child.stderr.pipe(options.log, { end: false }) }
    child.once('error', error => { console.error(error); resolve(1) })
    child.once('exit', resolve)
  })
}
const results = []
try {
  if (selected.some(name => ['api', 'smoke', 'e2e', 'load'].includes(name))) {
    if (await run(['qa/init-timeout-db.mjs'], root) !== 0) throw new Error('Start the disposable QA database first (see qa/README.md)')
    services = spawn(process.execPath, ['qa/serve.mjs'], { cwd: root, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const log = createWriteStream(path.join(artifacts, 'services-runner.log')); services.stdout.pipe(log); services.stderr.pipe(log)
    let ready = false
    for (let i = 0; i < 40; i++) {
      try {
        const api = await fetch('http://127.0.0.1:3189/api/v1/health', { signal: AbortSignal.timeout(2000) })
        const web = await fetch('http://127.0.0.1:4189', { signal: AbortSignal.timeout(2000) })
        if (api.ok && web.ok) { ready = true; break }
      } catch { /* wait for startup */ }
      await sleep(500)
    }
    if (!ready) throw new Error('QA services did not become healthy; see artifacts/*.log')
  }
  for (const name of selected) {
    if (name === 'report') await stop()
    console.log(`START ${name}`)
    const suite = suites[name], log = createWriteStream(path.join(artifacts, `${name}-runner.log`)), started = new Date().toISOString()
    const code = await run(suite.args, path.resolve(root, suite.cwd ?? '.'), { log, env: { ...(name === 'unit' ? { NODE_V8_COVERAGE: path.join(artifacts, 'backend-v8') } : {}), ...suite.env } })
    log.end(); results.push({ name, started, finished: new Date().toISOString(), exitCode: code }); console.log(`END ${name}: ${code}`)
    writeFileSync(path.join(artifacts, 'run-current.json'), JSON.stringify(results, null, 2))
  }
} finally {
  await stop()
  writeFileSync(path.join(artifacts, `run-${selected.join('-')}.json`), JSON.stringify(results, null, 2))
}
process.exitCode = results.some(result => result.exitCode !== 0) ? 1 : 0
