/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { lstatSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { checkEntries } = require('./check-build-entries.cjs')

const names = ['ffmpeg', 'ffprobe', 'dreamina']
function fail(code, tool = 'manifest') {
  throw new Error('WINDOWS_RESOURCE_' + code + ':' + tool)
}

function releaseManifest() {
  try {
    return JSON.parse(readFileSync(
      process.env.CANVAS_WINDOWS_TOOLS_MANIFEST || 'build/bin/checksums.json', 'utf8'
    ))
  } catch {
    fail('MANIFEST_REQUIRED')
  }
}

// Never execute the proprietary CLI during packaging: its pinned bytes are
// checked against the independently supplied release manifest just like FFmpeg.
function windowsVersion(file, name) {
  const res = spawnSync(file, ['-version'], {
    windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
  })
  if (res.status !== 0) fail('UNAVAILABLE', name)
  return new RegExp('^' + name + ' version (\\S+)').exec(res.stdout)?.[1]
}

function checkTools(directory, manifest, identify = process.platform === 'win32' ? windowsVersion : null) {
  if (manifest?.platform !== 'win32-x64') fail('PLATFORM')
  const versions = {}
  for (const name of names) {
    const file = resolve(directory, name + '.exe')
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) fail('MISSING', name)
    const metadata = manifest[name]
    if (!/^[0-9a-f]{64}$/i.test(metadata?.sha256 ?? '') ||
        !/^[a-z0-9][a-z0-9.+_-]{0,99}$/i.test(metadata?.version ?? '')) fail('METADATA', name)
    const bytes = readFileSync(file)
    if (createHash('sha256').update(bytes).digest('hex') !== metadata.sha256.toLowerCase())
      fail('HASH', name)
    const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0
    if (pe < 64 || pe + 6 > bytes.length || bytes.readUInt16LE(0) !== 0x5a4d ||
        bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664)
      fail('NOT_X64_PE', name)
    if (identify && name !== 'dreamina' && identify(file, name) !== metadata.version)
      fail('VERSION', name)
    versions[name] = metadata.version
  }
  if (versions.ffmpeg !== versions.ffprobe) fail('VERSION_PAIR')
  return versions
}

// electron-builder afterPack: independently check the files that would ship.
async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return
  const resources = join(context.appOutDir, 'resources')
  checkEntries(join(resources, 'app', 'out'), false)
  checkTools(join(resources, 'bin'), releaseManifest())
}
if (require.main === module && (!process.argv.includes('--native') || process.platform === 'win32')) {
  const versions = checkTools('build/bin', releaseManifest())
  console.log('WINDOWS_TOOLS_VERIFIED', { versions, nativeProbe: process.platform === 'win32' })
}
module.exports = afterPack
module.exports.checkTools = checkTools
