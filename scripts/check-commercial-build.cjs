/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { lstatSync, readdirSync, readFileSync } = require('node:fs')
const { extname, join } = require('node:path')
const { checkEntries } = require('./check-build-entries.cjs')

const parts = ['main', 'preload', 'renderer']

function collectCode(directory) {
  const result = []
  for (const name of readdirSync(directory)) {
    const file = join(directory, name)
    const stat = lstatSync(file)
    if (stat.isDirectory()) result.push(...collectCode(file))
    else if (!stat.isFile()) throw new Error('COMMERCIAL_BUILD_INVALID_ENTRY_KIND')
    else if (/\.map$/i.test(name)) throw new Error('COMMERCIAL_BUILD_SOURCE_MAP_FOUND')
    else if (['.js', '.cjs', '.mjs', '.html', '.css'].includes(extname(name))) {
      const bytes = readFileSync(file, 'utf8')
      if (/(?:\/\/[@#]|\/\*[@#])\s*sourceMappingURL=/.test(bytes)) {
        throw new Error('COMMERCIAL_BUILD_SOURCE_MAP_FOUND')
      }
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=\\n\r]{48,}/.test(bytes)) {
        throw new Error('COMMERCIAL_BUILD_PRIVATE_KEY_FOUND')
      }
      result.push(bytes)
    }
  }
  return result
}

function checkCommercialBuild(out, commercialRoot, developmentRoot) {
  if (readdirSync(out).sort().join(',') !== parts.join(',')) {
    throw new Error('COMMERCIAL_BUILD_OUTPUT_LAYOUT_INVALID')
  }
  const code = parts.map((part) => {
    const path = join(out, part)
    if (!lstatSync(path).isDirectory()) throw new Error('COMMERCIAL_BUILD_OUTPUT_LAYOUT_INVALID')
    return collectCode(path)
  })
  const entries = checkEntries(out, false)
  for (const part of code) {
    // The known development fingerprint may be compiled in as a deny marker.
    // The development public key itself must never ship in the commercial artifact.
    if (part.some((file) => file.includes(developmentRoot.publicKey))) {
      throw new Error('COMMERCIAL_BUILD_DEVELOPMENT_ROOT_FOUND')
    }
  }
  if (
    !code[0].some((file) => file.includes(commercialRoot.kid)) ||
    !code[0].some((file) => file.includes(commercialRoot.publicKey))
  ) {
    throw new Error('COMMERCIAL_BUILD_PRODUCTION_ROOT_NOT_EMBEDDED')
  }
  if (
    code
      .slice(1)
      .flat()
      .some((file) => file.includes(commercialRoot.kid) || file.includes(commercialRoot.publicKey))
  ) {
    throw new Error('COMMERCIAL_BUILD_PRODUCTION_ROOT_WRONG_TARGET')
  }
  return { ...entries, scannedSources: code.reduce((count, part) => count + part.length, 0) }
}

module.exports = { checkCommercialBuild }
