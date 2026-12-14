// Reuse the actual production CLI's aliases, plugins and target, but neither
// depend on a previous out/main build nor overwrite somebody's desktop app.
import { resolveConfig } from 'electron-vite'
import { build } from 'vite'
import { resolve } from 'node:path'
import { lstatSync } from 'node:fs'

const folder = process.argv[2]
if (!/^cli-[a-zA-Z0-9]{6}$/.test(folder)) throw new Error('INVALID_CLI_TEST_FOLDER')
const outDir = resolve('qa/verification', folder)
if (!lstatSync(outDir).isDirectory()) throw new Error('INVALID_CLI_TEST_DESTINATION')
const { config } = await resolveConfig({}, 'build', 'production')
const main = config?.main
const input = main?.build?.rollupOptions?.input?.['local-agent']
if (!input) throw new Error('MISSING_CLI_ENTRY')
await build({
  ...main,
  logLevel: 'error',
  build: {
    ...main.build,
    emptyOutDir: false,
    outDir,
    rollupOptions: { ...main.build.rollupOptions, input: { 'local-agent': input } }
  }
})
