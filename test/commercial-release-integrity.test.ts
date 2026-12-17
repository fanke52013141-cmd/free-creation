import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalBytes } from '../packages/license-protocol/src/canonical'
import { LEGACY_DEVELOPMENT_ROOT_KID } from '../src/main/security/license/trusted-root.generated'

/** Test-only ephemeral key objects. No private key export or signing authority in product code. */
const pair = generateKeyPairSync('ed25519')
const publicSpki = pair.publicKey.export({ format: 'der', type: 'spki' })
const key = {
  kid: 'sha256-' + createHash('sha256').update(publicSpki).digest('hex'),
  publicKey: publicSpki.toString('base64url')
}
const identity = {
  version: '1.0.0',
  electronVersion: '101.2.3',
  licenseRootKid: 'sha256-' + '6'.repeat(64)
}
const fixtures = [
  'canvas-studio.exe',
  'canvas-studio-agent.cmd',
  'chrome_100_percent.pak',
  'resources/app/out/main/index.js',
  'resources/app/out/main/local-agent.js',
  'resources/app/out/preload/index.js',
  'resources/app/out/preload/license.js',
  'resources/app/out/renderer/index.html',
  'resources/app/out/renderer/license.html',
  'resources/bin/ffmpeg.exe',
  'resources/bin/ffprobe.exe',
  'resources/bin/dreamina.exe',
  'resources/app/node_modules/external/native.node'
]
const control = {
  approvedRootKid: identity.licenseRootKid,
  approvedElectronVersion: identity.electronVersion,
  approvedArtifactKey: key
}
let tmp: string
let root: string
let receipt: string
let installer: string
let marker: string
let seal: string
let integrity: typeof import('../build/commercial-integrity')
type Job = Awaited<ReturnType<typeof integrity.prepareInventory>>

function writeFixture(path: string, bytes: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

function sealJob(job: Job): Buffer {
  const purpose =
    job.purpose === 'commercialInventoryV1'
      ? 'CS/commercial-resource-inventory/v1'
      : 'CS/commercial-installer-receipt/v1'
  // Independent reconstruction of the exact domain input at the offline signer boundary.
  const bytes = Buffer.concat([
    Buffer.from(purpose + '\0' + job.kid + '\0'),
    canonicalBytes(job.payload)
  ])
  expect(job.signingInputBase64url).toEqual(bytes.toString('base64url'))
  return canonicalBytes({
    kid: job.kid,
    payload: job.payload,
    sig: sign(null, bytes, pair.privateKey).toString('base64url')
  })
}
async function ready(): Promise<void> {
  writeFixture(seal, sealJob(await integrity.prepareInventory(root, identity)))
  writeFixture(receipt, sealJob(await integrity.prepareInstallerReceipt(root, installer, identity)))
}

beforeEach(async () => {
  vi.resetModules()
  // Only this unit-test module substitutes reviewed public pins; a spawned operator process
  // must still use the actual (closed) release configuration.
  vi.doMock('../build/commercial-offline-release', async (original) => {
    const actual = await original<typeof import('../build/commercial-offline-release')>()
    return { COMMERCIAL_OFFLINE_RELEASE: { ...actual.COMMERCIAL_OFFLINE_RELEASE, ...control } }
  })
  integrity = await import('../build/commercial-integrity')
  // Windows TEMP may use an 8.3 alias. Resolve only our new fixture directory,
  // never an installation path passed to the production integrity checks.
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'fc-integrity-test-')))
  root = join(tmp, 'package', 'immutable')
  seal = join(root, integrity.INVENTORY_FILE)
  installer = join(tmp, 'canvas-studio-commercial-offline-1.0.0-setup.exe')
  receipt = join(tmp, 'receipt.json')
  marker = join(tmp, 'private-profile', 'projects', 'not-part-of-the-application.bin')
  writeFixture(marker, 'unchanged project and license data')
  writeFixture(installer, 'synthetic installer only; never executed')
  writeFixture(
    join(root, 'resources/app/package.json'),
    JSON.stringify({
      name: 'canvas-studio',
      canvasBuildProfile: 'commercial-offline',
      canvasAppId: 'com.canvas-studio.commercial-offline',
      version: identity.version,
      main: './out/main/index.js'
    })
  )
  for (const file of fixtures) writeFixture(join(root, file), 'synthetic:' + file)
})

afterEach(() => {
  expect(readFileSync(marker, 'utf8')).toBe('unchanged project and license data')
  vi.doUnmock('../build/commercial-offline-release')
  vi.unstubAllEnvs()
  rmSync(tmp, { recursive: true, force: true })
})

describe('L4 signed directory inventory and detached final receipt', () => {
  it('refuses a legacy/noncommercial package, even when the main entry and version match', async () => {
    const metadata = join(root, 'resources/app/package.json')
    writeFixture(
      metadata,
      JSON.stringify({ name: 'canvas-studio', version: '1.0.0', main: './out/main/index.js' })
    )
    await expect(integrity.prepareInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_LAYOUT_INVALID'
    )
  })
  it('does not accept a newly signed manifest as a replacement for a missing application entry', async () => {
    await ready()
    const main = join(root, 'resources/app/out/main/index.js')
    writeFixture(main, '')
    await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_LAYOUT_INVALID'
    )
    await expect(integrity.prepareInstallerReceipt(root, installer, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_LAYOUT_INVALID'
    )
    expect(readFileSync(main).length).toBe(0)
  })
  it('verifies both artifacts and makes replacement preflight independent of the damaged installation', async () => {
    const large = join(root, 'resources/app/out/renderer/chunks/large.bin')
    writeFixture(large, Buffer.alloc(3 * 256 * 1024 + 7, 0x77))
    const job = await integrity.prepareInventory(root, identity)
    expect(JSON.stringify(job)).not.toContain(root)
    await ready()
    const snapshot = await integrity.verifyDelivery(root, installer, receipt, identity)
    expect(snapshot.files).toBe(fixtures.length + 2)
    expect(snapshot.manifestSha256).toBe(
      createHash('sha256').update(readFileSync(seal)).digest('hex')
    )
    expect(snapshot.installerSha256).toBe(
      createHash('sha256').update(readFileSync(installer)).digest('hex')
    )
    expect(await integrity.prepareInventory(root, identity)).toEqual(job)
    writeFixture(large, Buffer.alloc(3 * 256 * 1024 + 7, 0x78))
    await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_BYTES_MISMATCH'
    )
    await expect(integrity.verifyRepairMedia(installer, receipt, identity)).resolves.toEqual({
      manifestSha256: snapshot.manifestSha256,
      installerSha256: snapshot.installerSha256
    })
  })

  it.each(fixtures)(
    'detects a single changed file, preserving the caller bytes: %s',
    async (file) => {
      writeFixture(seal, sealJob(await integrity.prepareInventory(root, identity)))
      const target = join(root, file)
      writeFixture(target, 'Synthetic:' + file)
      await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
        'COMMERCIAL_RELEASE_BYTES_MISMATCH'
      )
      expect(readFileSync(target, 'utf8')).toBe('Synthetic:' + file)
    }
  )

  it('refuses unsigned additions, renames and missing entries, not only mismatched executables', async () => {
    writeFixture(seal, sealJob(await integrity.prepareInventory(root, identity)))
    const extra = join(root, 'extra.dll')
    writeFixture(extra, 'new')
    await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_BYTES_MISMATCH'
    )
    renameSync(extra, join(tmp, 'extra.dll'))
    renameSync(join(root, 'chrome_100_percent.pak'), join(root, 'renamed.pak'))
    await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_BYTES_MISMATCH'
    )
    renameSync(join(root, 'resources/bin/dreamina.exe'), join(tmp, 'moved.exe'))
    await expect(integrity.prepareInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_LAYOUT_INVALID'
    )
  })

  it.each([
    'resources/app/out/main/agent-flow-desktop.js',
    'resources/app/out/main/index.js.map',
    'resources/app.asar'
  ])('rejects unreviewed layout before producing inventory signing bytes: %s', async (file) => {
    writeFixture(join(root, file), 'test')
    await expect(integrity.prepareInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_LAYOUT_INVALID'
    )
  })

  it('accepts the physical package but refuses the same signed files via an aliased parent', async () => {
    await ready()
    const verified = await integrity.verifyInventory(root, identity)
    const alias = join(tmp, 'package-alias')
    symlinkSync(dirname(root), alias, process.platform === 'win32' ? 'junction' : 'dir')
    const aliasRoot = join(alias, 'immutable')
    expect(realpathSync.native(aliasRoot)).toBe(realpathSync.native(root))
    await expect(integrity.prepareInventory(aliasRoot, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_FILE_INVALID'
    )
    await expect(integrity.verifyInventory(aliasRoot, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_FILE_INVALID'
    )
    await expect(integrity.verifyInventory(root, identity)).resolves.toEqual(verified)
  })

  it('refuses external links and hard-linked inputs, without changing project files', async () => {
    const clean = await integrity.prepareInventory(root, identity)
    const junction = join(root, 'outside')
    symlinkSync(dirname(marker), junction, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(integrity.prepareInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_FILE_INVALID'
    )
    renameSync(junction, join(tmp, 'retained-junction'))
    await expect(integrity.prepareInventory(root, identity)).resolves.toEqual(clean)
    linkSync(marker, join(root, 'hard-linked'))
    await expect(integrity.prepareInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_FILE_INVALID'
    )
  })

  it('reads only the exact canonical signed document and refuses wrong scope or timestamp/extra fields', async () => {
    const job = await integrity.prepareInventory(root, identity)
    const valid = sealJob(job)
    const parsed = JSON.parse(valid.toString())
    for (const bad of [
      Buffer.concat([valid, Buffer.from('\n')]),
      Buffer.alloc(8193, 0x77),
      Buffer.from('{"kid":"duplicate",' + valid.toString().slice(1)),
      canonicalBytes({ ...parsed, extra: 1 }),
      canonicalBytes({ ...parsed, sig: 'A'.repeat(86) }),
      canonicalBytes({ ...parsed, payload: { ...parsed.payload, channel: 'distribution' } }),
      canonicalBytes({
        ...parsed,
        payload: { ...parsed.payload, files: parsed.payload.files + 1 }
      }),
      canonicalBytes({ ...parsed, payload: { ...parsed.payload, __proto__: null, unexpected: 1 } }),
      Buffer.concat([Buffer.from([0xff]), valid])
    ]) {
      writeFixture(seal, bad)
      await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
        /COMMERCIAL_RELEASE_(SIGNATURE|FILE)_INVALID/
      )
    }
    writeFixture(seal, valid)
    await expect(
      integrity.verifyInventory(root, { ...identity, version: '1.1.0' })
    ).rejects.toThrow('COMMERCIAL_RELEASE_SIGNATURE_INVALID')
    for (const other of [
      { ...identity, licenseRootKid: key.kid },
      { ...identity, electronVersion: '39.8.10' },
      { ...identity, licenseRootKid: LEGACY_DEVELOPMENT_ROOT_KID }
    ])
      await expect(integrity.verifyInventory(root, other)).rejects.toThrow(
        'COMMERCIAL_RELEASE_TRUST_UNAVAILABLE'
      )
  })

  it('rejects wrong purpose even with the right signer and a valid-looking inventory', async () => {
    const job = await integrity.prepareInventory(root, identity)
    const input = Buffer.concat([
      Buffer.from('CS/commercial-installer-receipt/v1\0' + job.kid + '\0'),
      canonicalBytes(job.payload)
    ])
    writeFixture(
      seal,
      canonicalBytes({
        kid: job.kid,
        payload: job.payload,
        sig: sign(null, input, pair.privateKey).toString('base64url')
      })
    )
    await expect(integrity.verifyInventory(root, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_SIGNATURE_INVALID'
    )
  })

  it('prevents mixing two valid inventories, changed final installer and copied inner signature', async () => {
    await ready()
    appendFileSync(join(root, 'resources/app/out/main/index.js'), 'second verified version')
    writeFixture(seal, sealJob(await integrity.prepareInventory(root, identity)))
    await expect(integrity.verifyDelivery(root, installer, receipt, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_BYTES_MISMATCH'
    )
    await expect(integrity.verifyRepairMedia(installer, seal, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_SIGNATURE_INVALID'
    )
    await expect(integrity.verifyRepairMedia(marker, receipt, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_LAYOUT_INVALID'
    )
    appendFileSync(installer, 'later modification')
    await expect(integrity.verifyRepairMedia(installer, receipt, identity)).rejects.toThrow(
      'COMMERCIAL_RELEASE_BYTES_MISMATCH'
    )
    expect(readFileSync(installer, 'utf8')).toContain('later modification')
  })

  it('reproducibly binds names and sizes even for zero-byte optional assets', async () => {
    writeFixture(join(root, 'resources/empty.bin'), '')
    const job = await integrity.prepareInventory(root, identity)
    const rows = [...fixtures, 'resources/app/package.json', 'resources/empty.bin']
      .sort()
      .map((path) => {
        const bytes = readFileSync(join(root, path))
        return {
          path,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex')
        }
      })
    expect(job.payload).toMatchObject({
      files: rows.length,
      bytes: rows.reduce((n, r) => n + r.size, 0),
      inventorySha256: createHash('sha256')
        .update(JSON.stringify(rows.map(({ path, sha256, size }) => ({ path, sha256, size }))))
        .digest('hex')
    })
  })

  it('the unmodified operator process rejects every action without enrolled pins; no user path or key leak', () => {
    const script = fileURLToPath(new URL('../scripts/commercial-integrity.ts', import.meta.url))
    const original = readdirSync(tmp).sort()
    for (const args of [
      ['prepare-inventory', root],
      ['verify-inventory', root],
      ['prepare-receipt', root, installer],
      ['verify-repair', installer, receipt],
      ['verify-delivery', root, installer, receipt],
      ['audit-devices', root, installer, receipt],
      ['force-sign', root]
    ]) {
      const result = spawnSync(
        process.execPath,
        ['--experimental-transform-types', '--no-warnings', script, ...args],
        {
          env: {
            ...process.env,
            ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            CANVAS_COMMERCIAL_APPROVED_ROOT_KID: identity.licenseRootKid,
            CANVAS_RELEASE_ARTIFACT_KEY: key.publicKey,
            CANVAS_RELEASE_ELECTRON_VERSION: identity.electronVersion
          },
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true
        }
      )
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(JSON.parse(result.stderr.trim())).toEqual({
        ok: false,
        releaseAuthorized: false,
        code:
          args[0] === 'force-sign'
            ? 'COMMERCIAL_RELEASE_ARGUMENT_INVALID'
            : 'COMMERCIAL_RELEASE_TRUST_UNAVAILABLE'
      })
    }
    expect(readdirSync(tmp).sort()).toEqual(original)
  })
})
