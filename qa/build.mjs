import { spawnSync } from 'node:child_process'
// Match the application's build script: typecheck must pass before Vite bundles.
for (const args of [['node_modules/vue-tsc/bin/vue-tsc.js', '--noEmit'], ['node_modules/vite/bin/vite.js', 'build']]) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true })
  if (result.status !== 0) { process.exitCode = result.status ?? 1; break }
}
