'use strict'
const { dirname } = require('node:path')
const { pathToFileURL } = require('node:url')
async function main() {
  const appBuilder = require.resolve('app-builder-lib', { paths: [dirname(require.resolve('electron-builder'))] })
  const rebuild = await import(pathToFileURL(require.resolve('@electron/rebuild', { paths: [dirname(appBuilder)] })).href)
  await rebuild.rebuild({ buildPath: process.cwd(), electronVersion: require('electron/package.json').version,
    arch: process.arch, onlyModules: ['better-sqlite3'], force: true })
}
main().catch(err => { console.error(err.message); process.exitCode = 1 })
