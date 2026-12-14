import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { QA, REQUIRED, checkEntries } = require('../scripts/check-build-entries.cjs')
const { checkTools } = require('../scripts/check-windows-resources.cjs')
let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'canvas-release-test-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('QA and production build boundaries', () => {
  it('rejects even one stale QA entry or a missing required production entry', () => {
    expect(() => checkEntries(root, false)).toThrow('BUILD_ENTRY_MISSING')
    for (const file of REQUIRED) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), 'fixture')
    }
    expect(checkEntries(root, false).qaEntries).toBe(0)
    expect(() => checkEntries(root, true)).toThrow('QA_ENTRY_MISSING')
    for (const name of QA) {
      writeFileSync(join(root, 'main', name + '.js'), 'test')
      expect(() => checkEntries(root, false)).toThrow('QA_ENTRY_IN_RELEASE')
    }
    expect(checkEntries(root, true).qaEntries).toBe(7)
  })
})

function resources(machine = 0x8664) {
  const manifest: Record<string, unknown> = { platform: 'win32-x64' }
  for (const tool of ['ffmpeg', 'ffprobe', 'dreamina']) {
    const fixture = Buffer.alloc(128)
    fixture.writeUInt16LE(0x5a4d, 0)
    fixture.writeUInt32LE(64, 60)
    fixture.writeUInt32LE(0x4550, 64)
    fixture.writeUInt16LE(machine, 68)
    writeFileSync(join(root, tool + '.exe'), fixture)
    manifest[tool] = { version: '7.1.1', sha256: createHash('sha256').update(fixture).digest('hex') }
  }
  return manifest
}

describe('Windows tools manifest (inert fixture bytes, no subprocess)', () => {
  it('checks matched tools and never executes the proprietary CLI', () => {
    const identify = vi.fn(() => '7.1.1')
    expect(checkTools(root, resources(), identify)).toMatchObject({ ffmpeg: '7.1.1', ffprobe: '7.1.1' })
    expect(identify).toHaveBeenCalledTimes(2)
  })
  it('blocks missing files, invalid platform, mismatched bytes and incompatible versions', () => {
    const manifest = resources()
    expect(() => checkTools(root, { platform: 'linux' }, null)).toThrow('PLATFORM')
    expect(() => checkTools(root, manifest, () => '4.3.2')).toThrow('VERSION')
    writeFileSync(join(root, 'ffmpeg.exe'), 'truncated')
    expect(() => checkTools(root, manifest, null)).toThrow('HASH:ffmpeg')
    rmSync(join(root, 'ffmpeg.exe'))
    expect(() => checkTools(root, manifest, null)).toThrow('MISSING:ffmpeg')
    expect(() => checkTools(root, resources(0x14c), null)).toThrow('NOT_X64_PE')
  })
})
