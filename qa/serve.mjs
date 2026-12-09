// Local-only QA services. No source changes, no production database, no Git writes.
import { spawn } from 'node:child_process'
import { mkdirSync, createWriteStream, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const artifacts = path.join(root, 'qa', 'artifacts')
mkdirSync(artifacts, { recursive: true })
mkdirSync(path.join(artifacts, 'backend-v8'), { recursive: true })
const children = []
function start(name, cwd, args, extra = {}) {
  const log = createWriteStream(path.join(artifacts, `${name}.log`))
  const child = spawn(process.execPath, args, {
    cwd: path.resolve(root, cwd), windowsHide: true,
    env: { ...process.env, PGHOST: '127.0.0.1', PGPORT: '55439', PGUSER: 'cardgame', PGPASSWORD: 'cardgame', PGDATABASE: 'cardgame', ...extra },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout.pipe(log); child.stderr.pipe(log)
  child.on('exit', code => console.log(`${name} exited: ${code}`))
  children.push(child)
}
start('api', 'server', ['--import', pathToFileURL(path.join(root,'qa/coverage-hook.mjs')).href, 'src/index.js'], { PORT: '3189', LONG_POLL_MS: '600', PHASE_DEADLINE_SECONDS: '60', NODE_V8_COVERAGE: path.join(artifacts, 'backend-v8') })
start('api-timeout', 'server', ['--import', pathToFileURL(path.join(root,'qa/coverage-hook.mjs')).href, 'src/index.js'], { PORT: '3190', PGDATABASE: 'cardgame_timeout', LONG_POLL_MS: '600', PHASE_DEADLINE_SECONDS: '2', PRESENCE_WINDOW_MS: '1000', NODE_V8_COVERAGE: path.join(artifacts, 'backend-v8') })
start('web', process.env.UITP_FRONT_DIR ?? '../UITP-front', ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '4189', '--strictPort'], { VITE_API_PROXY: 'http://127.0.0.1:3189' })
writeFileSync(path.join(artifacts, 'services.json'), JSON.stringify({ pids: children.map(c => c.pid), api: 'http://127.0.0.1:3189', timeoutApi: 'http://127.0.0.1:3190', web: 'http://127.0.0.1:4189', dbPort: 55439 }, null, 2))
console.log('QA services: API 3189 / timeout API 3190 / web 4189 / PostgreSQL 55439')
function stop() { for (const c of children.slice(0,2)) if(c.connected)c.send('qa-stop'); children[2].kill(); setTimeout(() => process.exit(), 1500).unref() }
process.on('SIGINT', stop); process.on('SIGTERM', stop)
process.on('message', message => { if(message==='qa-stop')stop() })
