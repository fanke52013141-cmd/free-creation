'use strict'
const { join } = require('node:path')
const { existsSync, readdirSync } = require('node:fs')

function profile(id = process.env.CANVAS_BUILD_PROFILE) {
  if (!['lite-image', 'lite-media'].includes(id)) throw Error('Explicit Lite profile required')
  const variant = id === 'lite-image' ? 'Image' : 'Media'
  return { id, product: 'Free Creation Lite ' + variant, appId: 'com.canvas-studio.' + id, media: variant === 'Media' }
}
function platform(os = process.platform, arch = process.arch) {
  if (os === 'win32' && arch === 'x64') return 'windows-x64'
  if (os === 'darwin' && arch === 'arm64') return 'macos-arm64'
  throw Error('No native acceptance target for ' + os + '-' + arch)
}
function archiveName(p, target, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha) || !['windows-x64', 'macos-arm64'].includes(target)) throw Error('Invalid target or source revision')
  return 'Free-Creation-' + p.id + '-' + target + '-' + sha.slice(0, 12)
}
function findUnpacked(out, p, os = process.platform) {
  const matches = readdirSync(out).map(e => join(out, e)).filter(e =>
    existsSync(join(e, p.product + (os === 'win32' ? '.exe' : '.app'))))
  if (matches.length !== 1) throw Error('Expected one fresh native build, got ' + matches.length)
  return os === 'win32' ? matches[0] : join(matches[0], p.product + '.app')
}
function resources(app, os = process.platform) {
  return join(app, ...(os === 'win32' ? ['resources'] : ['Contents', 'Resources']))
}
module.exports = { profile, platform, archiveName, findUnpacked, resources }
