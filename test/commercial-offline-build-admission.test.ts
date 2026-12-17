import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appBuildConfig } from '../electron.vite.config'
import { COMMERCIAL_OFFLINE_RELEASE } from '../build/commercial-offline-release'
import { resolveBuildProfile } from '../scripts/commercial-build-profile'
import { TRUSTED_ROOT } from '../src/main/security/license/trusted-root.generated'

/** RFC 8032 public test vector only: no generated or imported signing key. */
const publicSpki = Buffer.from('302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex')
const fixture = {
  version: 1, environment: 'production',
  publicKey: publicSpki.toString('base64url'),
  kid: 'sha256-' + createHash('sha256').update(publicSpki).digest('hex')
}
const mismatchedKid = 'sha256-' + '0'.repeat(64)
const selection = { command: 'build' as const, mode: 'commercial-offline', approvedRootKid: fixture.kid }
const regular = { command: 'build' as const, mode: 'production', approvedRootKid: null }
const commercial = { CANVAS_BUILD_PROFILE: 'commercial-offline' }
let directory: string
let file: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cs-l0-public-root-'))
  file = join(directory, 'synthetic-public.json')
  writeFileSync(file, JSON.stringify(fixture))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})
const env = (): NodeJS.ProcessEnv => ({ ...commercial, CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE: file })

describe('Commercial build admission', () => {
  it('retains established dev, normal, owner and distribution build selection', () => {
    for (const [owner, distribution] of [[false, false], [true, false], [false, true]] as const) {
      expect(resolveBuildProfile({
        ...(owner ? { CANVAS_OWNER: '1' } : {}),
        ...(distribution ? { CANVAS_DISTRIBUTION: '1' } : {})
      }, regular)).toEqual({ commercial: false, owner, distribution, trustedRoot: null })
    }
    expect(resolveBuildProfile({ CANVAS_LICENSE_DEV_BYPASS: '1' },
      { command: 'serve', mode: 'development', approvedRootKid: null }).commercial).toBe(false)
  })

  it('test-only positive fixture resolves public material; actual Vite build cannot approve it', () => {
    expect(resolveBuildProfile(env(), selection)).toEqual({
      commercial: true, owner: false, distribution: false,
      trustedRoot: { kid: fixture.kid, publicKey: fixture.publicKey }
    })
    expect(COMMERCIAL_OFFLINE_RELEASE.approvedRootKid).not.toBe(fixture.kid)
    vi.stubEnv('NODE_ENV', 'production')
    // The real verification runner injects CANVAS_OWNER and CANVAS_QA_OUTPUT_ROOT.
    // Never treat that earlier profile rejection as proof of the root-pin check.
    for (const key of [
      'NODE_PATH', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CANVAS_DATA_DIR',
      'CANVAS_OWNER', 'CANVAS_DISTRIBUTION', 'CANVAS_LICENSE_DEV_BYPASS', 'ELECTRON_RENDERER_URL',
      'CANVAS_LICENSE_ALLOW_SOFTWARE_DEVICE', 'CANVAS_LICENSE_TRUSTED_ROOT_STORE',
      ...Object.keys(process.env).filter((name) => /^(?:CANVAS_QA_|CS_LICENSE_QA_)/i.test(name))
    ]) vi.stubEnv(key, '')
    vi.stubEnv('CANVAS_BUILD_PROFILE', 'commercial-offline')
    vi.stubEnv('CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE', file)
    vi.stubEnv('CANVAS_COMMERCIAL_APPROVED_ROOT_KID', fixture.kid)
    for (const [key, value] of [['CANVAS_OWNER', '1'], ['CANVAS_QA_OUTPUT_ROOT', 'qa/verification']]) {
      vi.stubEnv(key, value)
      expect(() => appBuildConfig({ command: 'build', mode: 'commercial-offline' }))
        .toThrow('COMMERCIAL_BUILD_PROFILE_CONFLICT')
      vi.stubEnv(key, '')
    }
    expect(() => appBuildConfig({ command: 'build', mode: 'commercial-offline' })).toThrow(
      COMMERCIAL_OFFLINE_RELEASE.approvedRootKid === null
        ? 'COMMERCIAL_BUILD_ROOT_NOT_APPROVED' : 'COMMERCIAL_BUILD_ROOT_FINGERPRINT_MISMATCH'
    )
  })

  it.each(['qa', 'development', 'production'])('does not admit commercial from the %s build setup', (mode) => {
    expect(() => resolveBuildProfile(env(), { ...selection, mode }))
      .toThrow('COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH')
  })

  it('rejects serving, unknown profile names, and stray commercial config on existing profiles', () => {
    expect(() => resolveBuildProfile(env(), { ...selection, command: 'serve' }))
      .toThrow('COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH')
    expect(() => resolveBuildProfile({}, selection)).toThrow('COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH')
    expect(() => resolveBuildProfile({ CANVAS_BUILD_PROFILE: 'unknown' }, regular))
      .toThrow('COMMERCIAL_BUILD_PROFILE_UNKNOWN')
    expect(() => resolveBuildProfile({ CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE: file }, regular))
      .toThrow('COMMERCIAL_BUILD_PROFILE_CONFLICT')
  })

  it.each([
    'CANVAS_OWNER', 'CANVAS_DISTRIBUTION', 'CANVAS_LICENSE_DEV_BYPASS',
    'CANVAS_LICENSE_TRUSTED_ROOT_STORE', 'CANVAS_LICENSE_ALLOW_SOFTWARE_DEVICE', 'ELECTRON_RENDERER_URL',
    'CANVAS_QA_URL', 'CS_LICENSE_QA_CFG', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE', 'NODE_ENV'
  ])('does not mix the production profile with %s', (key) => {
    expect(() => resolveBuildProfile({ ...env(), [key]: 'fixture-value' }, selection))
      .toThrow('COMMERCIAL_BUILD_PROFILE_CONFLICT')
  })

  it('refuses absent/unreadable/unapproved public pins and fingerprint disagreements', () => {
    expect(() => resolveBuildProfile(commercial, selection)).toThrow('COMMERCIAL_BUILD_ROOT_REQUIRED')
    expect(() => resolveBuildProfile({ ...env(), CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE: join(directory, 'not-found') }, selection))
      .toThrow('COMMERCIAL_BUILD_ROOT_UNREADABLE')
    expect(() => resolveBuildProfile(env(), { ...selection, approvedRootKid: null }))
      .toThrow('COMMERCIAL_BUILD_ROOT_NOT_APPROVED')
    expect(() => resolveBuildProfile({
      ...env(), CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE: join(directory, 'unreadable-but-not-enrolled')
    }, { ...selection, approvedRootKid: null })).toThrow('COMMERCIAL_BUILD_ROOT_NOT_APPROVED')
    expect(() => resolveBuildProfile(env(), { ...selection, approvedRootKid: mismatchedKid }))
      .toThrow('COMMERCIAL_BUILD_ROOT_FINGERPRINT_MISMATCH')
    writeFileSync(file, JSON.stringify({ ...fixture, kid: mismatchedKid }))
    expect(() => resolveBuildProfile(env(), selection)).toThrow('COMMERCIAL_BUILD_ROOT_FINGERPRINT_MISMATCH')
  })

  it.each([
    JSON.stringify({ ...fixture, environment: 'development' }),
    JSON.stringify({ ...fixture, ...TRUSTED_ROOT })
  ])('refuses development public material even when selected', (contents) => {
    writeFileSync(file, contents)
    expect(() => resolveBuildProfile(env(), selection)).toThrow('COMMERCIAL_BUILD_ROOT_DEVELOPMENT')
  })

  it.each([
    ['unreadable empty document', ''],
    ['unexpected metadata', JSON.stringify({ ...fixture, testExtra: 'not a public trust root field' })],
    ['unexpected private field', JSON.stringify({ ...fixture, privateKeyPem: 'SYNTHETIC_CLOSED_CANARY' })],
    ['noncanonical encoding', JSON.stringify({ ...fixture, publicKey: fixture.publicKey + '=' })],
    ['duplicate key', '{ "version":1,"version":1 }'],
    ['oversized input', 'x'.repeat(4097)]
  ])('rejects unsafe or invalid root files without echoing their contents (%s)', (_case, contents) => {
    writeFileSync(file, contents)
    try {
      resolveBuildProfile(env(), selection)
      throw new Error('build admitted invalid root unexpectedly')
    } catch (error) {
      expect(String(error)).toBe('Error: COMMERCIAL_BUILD_ROOT_INVALID')
      expect(String(error)).not.toContain('SYNTHETIC_CLOSED_CANARY')
      expect(String(error)).not.toContain(directory)
    }
  })

  function stagedOutput(): string {
    const out = join(directory, 'isolated-build-output')
    for (const entry of [
      'main/index.js', 'main/local-agent.js', 'preload/index.js', 'preload/license.js',
      'renderer/index.html', 'renderer/license.html'
    ]) {
      const path = join(out, entry)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, entry === 'main/index.js' ? JSON.stringify(fixture) : 'staging fixture\n')
    }
    return out
  }

  it('independently checks staged entry layout and keeps public build trust out of preload and renderer', () => {
    const load = createRequire(import.meta.url)
    const { checkCommercialBuild } = load('../scripts/check-commercial-build.cjs') as {
      checkCommercialBuild: (out: string, production: typeof fixture, development: typeof TRUSTED_ROOT) => unknown
    }
    const out = stagedOutput()
    expect(checkCommercialBuild(out, fixture, TRUSTED_ROOT)).toEqual({
      target: 'production', required: 6, qaEntries: 0, scannedSources: 6
    })
    // A compiled deny-list fingerprint is not itself trust material.
    writeFileSync(join(out, 'main', 'known-denied-kid.cjs'), TRUSTED_ROOT.kid)
    expect(checkCommercialBuild(out, fixture, TRUSTED_ROOT)).toMatchObject({ required: 6 })
    const preload = join(out, 'preload', 'license.js')
    writeFileSync(preload, fixture.publicKey)
    expect(() => checkCommercialBuild(out, fixture, TRUSTED_ROOT))
      .toThrow('COMMERCIAL_BUILD_PRODUCTION_ROOT_WRONG_TARGET')
  })

  it.each([
    ['main/agent-flow-desktop.js', 'fixture', 'QA_ENTRY_IN_RELEASE:agent-flow-desktop'],
    ['renderer/fake.js.map', '{}', 'COMMERCIAL_BUILD_SOURCE_MAP_FOUND'],
    ['renderer/fake.js', '// # comment\n//# sourceMappingURL=inline', 'COMMERCIAL_BUILD_SOURCE_MAP_FOUND'],
    ['main/fake.cjs', TRUSTED_ROOT.publicKey, 'COMMERCIAL_BUILD_DEVELOPMENT_ROOT_FOUND'],
    ['main/index.js', 'public staged lookup omitted', 'COMMERCIAL_BUILD_PRODUCTION_ROOT_NOT_EMBEDDED'],
    ['main/fake.cjs', '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(64), 'COMMERCIAL_BUILD_PRIVATE_KEY_FOUND']
  ])('rejects prohibited build staging content in %s', (relative, content, code) => {
    const load = createRequire(import.meta.url)
    const { checkCommercialBuild } = load('../scripts/check-commercial-build.cjs') as {
      checkCommercialBuild: (out: string, production: typeof fixture, development: typeof TRUSTED_ROOT) => unknown
    }
    const out = stagedOutput()
    writeFileSync(join(out, relative), content)
    expect(() => checkCommercialBuild(out, fixture, TRUSTED_ROOT)).toThrow(code)
  })

  it('keeps the commercial installer hard-closed in L0 independently of compilation', async () => {
    const load = createRequire(import.meta.url)
    const packGate = load('../scripts/block-commercial-offline-packaging.cjs') as () => Promise<void>
    await expect(packGate()).rejects.toThrow('COMMERCIAL_PACKAGE_RELEASE_GATE_PENDING')
  })
})
