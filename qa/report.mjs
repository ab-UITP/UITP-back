import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const qa = path.dirname(fileURLToPath(import.meta.url)), root = path.dirname(qa), a = path.join(qa, 'artifacts')
const venv = path.join(qa, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const python = process.env.PYTHON ?? (existsSync(venv) ? venv : process.platform === 'win32' ? 'python' : 'python3')
function execute(binary, args) {
  const result = spawnSync(binary, args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
  return result.stdout
}
execute(python, [path.join(qa, 'merge_reports.py')])
execute(python, ['-m', 'junit2htmlreport', path.join(a, 'combined.xml'), path.join(a, 'TEST_RESULTS.html')])
writeFileSync(path.join(a, 'backend-coverage.log'), execute(process.execPath, [path.join(qa, 'node_modules/c8/bin/c8.js'), 'report', '--temp-directory', path.join(a, 'backend-v8'), '--reports-dir', path.join(a, 'backend-coverage'), '--reporter=html', '--reporter=json-summary', '--reporter=text-summary', '--all', '--src', 'server/src', '--include', 'server/src/**/*.js']))
const frontend = JSON.parse(readFileSync(path.join(a, 'frontend.json'), 'utf8'))
const validation = {}
for (const name of readdirSync(a).filter(name => name.startsWith('run-') && name.endsWith('.json'))) {
  for (const result of JSON.parse(readFileSync(path.join(a, name), 'utf8'))) {
    if (!validation[result.name] || result.finished > validation[result.name].finished) validation[result.name] = result
  }
}
const summary = {
  generated: new Date().toISOString(),
  applicationRevisions: { backend: '88dd8b13e465d5792b81652150bb69c93c008e06', frontend: '1dad934baccbd7643627a7ef04ce4b7da0fec50d' },
  frontend: { tests: frontend.numTotalTests, passed: frontend.numPassedTests, failed: frontend.numFailedTests, coverage: JSON.parse(readFileSync(path.join(a, 'frontend-coverage/coverage-summary.json'), 'utf8')).total },
  backendCoverage: JSON.parse(readFileSync(path.join(a, 'backend-coverage/coverage-summary.json'), 'utf8')).total,
  browser: JSON.parse(readFileSync(path.join(a, 'e2e.json'), 'utf8')).stats,
  load: JSON.parse(readFileSync(path.join(a, 'load.json'), 'utf8')),
  validation,
}
writeFileSync(path.join(a, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(execute(python, [path.join(qa, 'human_report.py')]))
