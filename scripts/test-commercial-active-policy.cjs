/* eslint-disable @typescript-eslint/no-require-imports */
/** Isolated synthetic desktop acceptance, never bundled into the app or an installer. */
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { buildSync } = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }))

const stage = mkdtempSync(join(tmpdir(), 'fc-commercial-desktop-test-'))
const compile = (source, target, browser = false) => buildSync({
  entryPoints: [resolve(source)], bundle: true, outfile: join(stage, target),
  platform: browser ? 'browser' : 'node', format: browser ? 'iife' : 'cjs',
  external: ['electron'], target: 'es2022',
  define: { __CANVAS_OWNER__: 'false', __CANVAS_DISTRIBUTION__: 'false', __CANVAS_COMMERCIAL_OFFLINE__: 'true' },
  alias: { '@shared': resolve('src/shared'), '@free-creation/license-protocol': resolve('packages/license-protocol/src/index.ts') }
})
try {
  compile('test/harness/commercial-license/active-policy-electron.ts', 'main/entry.cjs')
  compile('src/preload/license.ts', 'preload/license.js')
  compile('src/renderer/src/license/main.ts', 'renderer/src/license/main.js', true)
  mkdirSync(join(stage, 'renderer/src/assets'), { recursive: true })
  for (const file of ['src/assets/scrollbars.css', 'src/license/license.css'])
    copyFileSync(join('src/renderer', file), join(stage, 'renderer', file))
  writeFileSync(join(stage, 'renderer/license.html'), readFileSync('src/renderer/license.html', 'utf8')
    .replace('src="/src/license/main.ts"', 'src="./src/license/main.js"'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const flags = process.platform === 'linux' && !env.DISPLAY ? ['--ozone-platform=headless'] : []
  const test = spawnSync(require('electron'), [...flags, join(stage, 'main/entry.cjs')], {
    env, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 45000, windowsHide: true
  })
  const marker = 'COMMERCIAL_DESKTOP_CHECK '
  const rows = (test.stdout ?? '').split(/\r?\n/).filter((line) => line.startsWith(marker))
  const receipt = rows.length === 1 ? JSON.parse(rows[0].slice(marker.length)) : undefined
  if (test.error || test.status !== 0 || !receipt?.passed || receipt.picks !== 4 ||
      receipt.newCallsAfterRevocation !== 0 || !receipt.beforeUnloadSaved || !receipt.replacementAccepted) {
    process.stderr.write(JSON.stringify({
      code: 'COMMERCIAL_DESKTOP_TEST_INCOMPLETE', status: test.status, signal: test.signal, markers: rows.length
    }) + '\n')
    process.exitCode = 1
  } else {
    process.stdout.write(rows[0] + '\n')
  }
} finally {
  // Only this run's unique synthetic test directory; never a profile or application directory.
  rmSync(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
}
