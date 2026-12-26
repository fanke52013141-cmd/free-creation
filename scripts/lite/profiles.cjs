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
/** Short ordinary filenames avoid legacy Windows shell extraction path limits.
 * The full commit identity remains in each receipt, SOURCE.txt and release tag. */
function deliveryIdentity(p,target) {
  if(!['windows-x64','macos-arm64'].includes(target)||!['lite-image','lite-media'].includes(p?.id)) throw Error('Invalid delivery target or product')
  const variant=p.id==='lite-image'?'Image':'Media', host=target==='windows-x64'?'Win':'Mac'
  return {variant,host}
}
function archiveName(p, target, sha) {
  if (typeof sha!=='string'||!/^[0-9a-f]{40}$/.test(sha)) throw Error('Invalid target or source revision')
  const {variant,host}=deliveryIdentity(p,target)
  return 'FC-'+host+'-'+variant+'-'+sha.slice(0,12)
}
function archiveFolder(p,target) {
  const {variant,host}=deliveryIdentity(p,target)
  return host==='Win'?'FC-'+variant:p.product
}
// The Actions wrapper is NOT the normal download. Eliminate duplicate full
// revision/path prefixes, while staying unique inside the current workflow run.
function artifactName(p,target) {
  const {variant,host}=deliveryIdentity(p,target)
  return 'FC-'+host[0]+variant[0]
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
module.exports = { profile, platform, archiveName, archiveFolder, artifactName, findUnpacked, resources }
