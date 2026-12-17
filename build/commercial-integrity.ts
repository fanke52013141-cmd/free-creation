/**
 * Commercial Windows directory layout v1. Verification only: no signing, subprocess,
 * update, profile, network or deletion API. The two signing jobs have separate purposes.
 * Paths always come from the local directory, never from an untrusted signed document.
 */
import { createHash, createPublicKey } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import {
  canonicalBytes,
  decodeBase64Url,
  parseStrictJson,
  signingInput
} from '../packages/license-protocol/src/canonical.ts'
import { kidFromSpki, verifyWithPurpose } from '../packages/license-protocol/src/sign.ts'
import { LEGACY_DEVELOPMENT_ROOT_KID } from '../src/main/security/license/trusted-root.generated.ts'
import { COMMERCIAL_OFFLINE_RELEASE as release } from './commercial-offline-release.ts'

export const INVENTORY_FILE = 'canvas-studio.inventory.json'
export const COMMERCIAL_EXECUTABLE = 'canvas-studio.exe'
const MAX_ENTRIES = 100_000
const MAX_BYTES = 16 * 1024 ** 3
const MAX_FILE = 4 * 1024 ** 3
const MAX_SEAL = 8192
const SHA256 = /^[a-f0-9]{64}$/
const KID = /^sha256-[a-f0-9]{64}$/
const VERSION = /^\d{1,7}\.\d{1,7}\.\d{1,7}$/
const requiredFiles = [
  COMMERCIAL_EXECUTABLE,
  'canvas-studio-agent.cmd',
  'resources/app/package.json',
  'resources/app/out/main/index.js',
  'resources/app/out/main/local-agent.js',
  'resources/app/out/preload/index.js',
  'resources/app/out/preload/license.js',
  'resources/app/out/renderer/index.html',
  'resources/app/out/renderer/license.html',
  'resources/bin/ffmpeg.exe',
  'resources/bin/ffprobe.exe',
  'resources/bin/dreamina.exe'
]
const rootFields = {
  channel: z.literal('commercial-offline'),
  appId: z.literal('com.canvas-studio.commercial-offline'),
  platform: z.literal('win32-x64'),
  version: z.string().regex(VERSION),
  electronVersion: z.string().regex(VERSION),
  licenseRootKid: z.string().regex(KID),
  releaseKid: z.string().regex(KID)
}
const identitySchema = z.strictObject(rootFields)
const inventorySchema = z.strictObject({
  ...rootFields,
  kind: z.literal('inventory-v1'),
  files: z.number().int().positive().max(MAX_ENTRIES),
  bytes: z.number().int().positive().max(MAX_BYTES),
  inventorySha256: z.string().regex(SHA256)
})
const receiptSchema = z.strictObject({
  ...rootFields,
  kind: z.literal('installer-v1'),
  manifestSha256: z.string().regex(SHA256),
  installerName: z.string().max(128),
  installerSize: z.number().int().positive().max(MAX_FILE),
  installerSha256: z.string().regex(SHA256)
})

type Inventory = z.infer<typeof inventorySchema>
type Receipt = z.infer<typeof receiptSchema>
type Purpose = 'commercialInventoryV1' | 'commercialInstallerV1'
export type CommercialArtifactIdentity = {
  version: string
  electronVersion: string | null | undefined
  licenseRootKid: string | null
}
type Code =
  | 'COMMERCIAL_RELEASE_TRUST_UNAVAILABLE'
  | 'COMMERCIAL_RELEASE_LAYOUT_INVALID'
  | 'COMMERCIAL_RELEASE_SIGNATURE_INVALID'
  | 'COMMERCIAL_RELEASE_BYTES_MISMATCH'
  | 'COMMERCIAL_RELEASE_FILE_INVALID'
  | 'COMMERCIAL_RELEASE_ARGUMENT_INVALID'
  | 'COMMERCIAL_RELEASE_IO_FAILED'
  | 'COMMERCIAL_RELEASE_EVIDENCE_INVALID'

export class CommercialIntegrityError extends Error {
  constructor(readonly code: Code) {
    super(code)
  }
}
function fail(code: Code): never {
  throw new CommercialIntegrityError(code)
}
function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Caller describes only the observed version/root. Trust is always from reviewed source. */
function trusted(identity: CommercialArtifactIdentity): {
  fields: z.infer<typeof identitySchema>
  publicKey: string
} {
  const pin = release.approvedArtifactKey
  const root = release.approvedRootKid
  const electron = release.approvedElectronVersion
  if (
    !pin ||
    !root ||
    !electron ||
    !VERSION.test(electron) ||
    Object.keys(pin).sort().join(',') !== 'kid,publicKey' ||
    !KID.test(root) ||
    !KID.test(pin.kid) ||
    pin.kid === root ||
    pin.kid === LEGACY_DEVELOPMENT_ROOT_KID ||
    root === LEGACY_DEVELOPMENT_ROOT_KID ||
    identity.licenseRootKid !== root ||
    identity.electronVersion !== electron ||
    !VERSION.test(identity.version) ||
    pin.publicKey.length !== 59
  )
    return fail('COMMERCIAL_RELEASE_TRUST_UNAVAILABLE')
  try {
    const bytes = decodeBase64Url(pin.publicKey)
    const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' })
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      kidFromSpki(bytes) !== pin.kid ||
      !key.export({ type: 'spki', format: 'der' }).equals(bytes)
    )
      return fail('COMMERCIAL_RELEASE_TRUST_UNAVAILABLE')
    const fields = identitySchema.parse({
      channel: release.profile,
      appId: release.appId,
      platform: 'win32-x64',
      version: identity.version,
      electronVersion: electron,
      licenseRootKid: root,
      releaseKid: pin.kid
    })
    return { fields, publicKey: pin.publicKey }
  } catch {
    return fail('COMMERCIAL_RELEASE_TRUST_UNAVAILABLE')
  }
}

function assertLocalPath(path: string): void {
  // Electron can interpret .asar in fs calls, including lstat. Version 1 seals a
  // physical directory only. Reject archives before a filesystem API sees them.
  if (/\.asar(?:[\\/]|$)/i.test(path)) fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
  // Windows must be an absolute drive path, never a UNC/device path or ADS.
  if (
    !isAbsolute(path) ||
    dirname(path) === path ||
    (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(path) || path.slice(2).includes(':')))
  )
    fail('COMMERCIAL_RELEASE_FILE_INVALID')
}
async function directory(path: string): Promise<void> {
  assertLocalPath(path)
  const info = await lstat(path)
  if (!info.isDirectory() || relative(resolve(path), await realpath(path)) !== '')
    fail('COMMERCIAL_RELEASE_FILE_INVALID')
}
function unchanged(before: Stats, after: Stats): boolean {
  return (
    after.isFile() &&
    after.nlink === 1 &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.ctimeMs === after.ctimeMs &&
    before.mtimeMs === after.mtimeMs
  )
}

/** Do not allocate untrusted sizes. Same-handle reads include an extra byte for growth checks. */
async function readFileDigest(
  path: string,
  limit: number,
  collect = false
): Promise<{
  size: number
  sha256: string
  bytes: Buffer
}> {
  assertLocalPath(path)
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > limit)
    fail('COMMERCIAL_RELEASE_FILE_INVALID')
  const fd = await open(
    path,
    constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  )
  try {
    if (!unchanged(before, await fd.stat())) fail('COMMERCIAL_RELEASE_FILE_INVALID')
    const sha = createHash('sha256')
    const buffer = Buffer.alloc(Math.min(before.size + 1, 256 * 1024))
    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      const { bytesRead } = await fd.read(
        buffer,
        0,
        Math.min(buffer.length, before.size + 1 - offset),
        offset
      )
      if (!bytesRead) break
      offset += bytesRead
      if (offset > before.size) fail('COMMERCIAL_RELEASE_FILE_INVALID')
      const chunk = buffer.subarray(0, bytesRead)
      sha.update(chunk)
      if (collect) chunks.push(Buffer.from(chunk))
    }
    if (
      offset !== before.size ||
      !unchanged(before, await fd.stat()) ||
      !unchanged(before, await lstat(path))
    )
      fail('COMMERCIAL_RELEASE_FILE_INVALID')
    return { size: offset, sha256: sha.digest('hex'), bytes: Buffer.concat(chunks) }
  } finally {
    await fd.close()
  }
}

function parseBytes(bytes: Buffer): unknown {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  parseStrictJson(text)
  return JSON.parse(text, (key, value: unknown) => {
    if (key === '__proto__') fail('COMMERCIAL_RELEASE_FILE_INVALID')
    return value
  })
}

function validName(name: string): boolean {
  return (
    !!name &&
    name !== '.' &&
    name !== '..' &&
    name === name.normalize('NFC') &&
    !/[<>:"/\\|?*]/.test(name) &&
    !/[ .]$/.test(name) &&
    !Array.from(name).some((c) => c.charCodeAt(0) < 32) &&
    !/^(?:con|aux|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
}

async function measure(
  root: string,
  version: string
): Promise<Pick<Inventory, 'files' | 'bytes' | 'inventorySha256'>> {
  await directory(root)
  // Validate the expected fixed anchor before walking a potentially wrong folder.
  for (const part of ['resources', 'resources/app']) await directory(join(root, part))
  const metadata = (
    await readFileDigest(join(root, 'resources/app/package.json'), 256 * 1024, true)
  ).bytes
  try {
    z.object({
      name: z.literal('canvas-studio'),
      canvasBuildProfile: z.literal(release.profile),
      canvasAppId: z.literal(release.appId),
      version: z.literal(version),
      main: z.literal('./out/main/index.js')
    }).parse(parseBytes(metadata))
  } catch {
    fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
  }

  const required = new Set(requiredFiles)
  const files: { path: string; size: number; sha256: string }[] = []
  let count = 0
  let bytes = 0
  async function walk(folder: string, prefix: string, depth: number): Promise<void> {
    if (depth > 64) fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
    const names = new Set<string>()
    for await (const entry of await opendir(folder)) {
      const rel = prefix + entry.name
      const lower = entry.name.toLowerCase()
      if (
        (rel !== INVENTORY_FILE && ++count > MAX_ENTRIES) ||
        !validName(entry.name) ||
        rel.length > 1024 ||
        names.has(lower) ||
        /\.asar$/i.test(rel)
      )
        fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
      names.add(lower)
      const path = join(folder, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) fail('COMMERCIAL_RELEASE_FILE_INVALID')
      if (rel === INVENTORY_FILE) {
        if (!info.isFile() || info.nlink !== 1) fail('COMMERCIAL_RELEASE_FILE_INVALID')
        continue
      }
      if (
        rel.toLowerCase() === INVENTORY_FILE ||
        /^resources\/app\/out\/(?:.*\.map$|main\/(?:agent-flow-(?:c0|model-probe|assets|commands|desktop)|media-local|save-recovery)\.js$)/i.test(
          rel
        )
      )
        fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
      if (info.isDirectory()) {
        await directory(path)
        await walk(path, rel + '/', depth + 1)
        continue
      }
      const file = await readFileDigest(path, Math.min(MAX_FILE, MAX_BYTES - bytes))
      if (required.has(rel) && !file.size) fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
      if (rel === 'resources/app/package.json' && file.sha256 !== digest(metadata))
        fail('COMMERCIAL_RELEASE_BYTES_MISMATCH')
      required.delete(rel)
      bytes += file.size
      files.push({ path: rel, size: file.size, sha256: file.sha256 })
    }
  }
  await walk(root, '', 0)
  if (required.size) fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files: files.length, bytes, inventorySha256: digest(canonicalBytes(files)) }
}

type Job = {
  purpose: Purpose
  kid: string
  payload: Inventory | Receipt
  signingInputBase64url: string
}
function signingJob(purpose: Purpose, payload: Inventory | Receipt): Job {
  const kid = payload.releaseKid
  return {
    purpose,
    kid,
    payload,
    signingInputBase64url: signingInput(purpose, kid, canonicalBytes(payload)).toString('base64url')
  }
}

export async function prepareInventory(
  root: string,
  identity: CommercialArtifactIdentity
): Promise<Job> {
  const { fields } = trusted(identity)
  const measured = await measure(root, fields.version)
  return signingJob('commercialInventoryV1', { ...fields, kind: 'inventory-v1', ...measured })
}

async function readSeal(
  file: string,
  identity: CommercialArtifactIdentity,
  purpose: Purpose
): Promise<{
  payload: Inventory | Receipt
  sealSha256: string
}> {
  const { fields, publicKey } = trusted(identity)
  const { bytes, sha256 } = await readFileDigest(file, MAX_SEAL, true)
  try {
    const schema = purpose === 'commercialInventoryV1' ? inventorySchema : receiptSchema
    const envelope = z
      .strictObject({
        kid: z.literal(fields.releaseKid),
        payload: schema,
        sig: z.string().length(86)
      })
      .parse(parseBytes(bytes))
    if (
      !canonicalBytes(envelope).equals(bytes) ||
      !canonicalBytes({ ...envelope.payload, ...fields }).equals(
        canonicalBytes(envelope.payload)
      ) ||
      !verifyWithPurpose({
        purpose,
        kid: fields.releaseKid,
        publicKey,
        payloadBytes: canonicalBytes(envelope.payload),
        sig: envelope.sig
      })
    )
      fail('COMMERCIAL_RELEASE_SIGNATURE_INVALID')
    return { payload: envelope.payload, sealSha256: sha256 }
  } catch {
    return fail('COMMERCIAL_RELEASE_SIGNATURE_INVALID')
  }
}

export async function verifyInventory(
  root: string,
  identity: CommercialArtifactIdentity
): Promise<{
  manifestSha256: string
  files: number
  bytes: number
}> {
  // Enforce enrollment and a fixed local path before reading anything from the package.
  trusted(identity)
  await directory(root)
  const { payload, sealSha256 } = await readSeal(
    join(root, INVENTORY_FILE),
    identity,
    'commercialInventoryV1'
  )
  if (payload.kind !== 'inventory-v1') return fail('COMMERCIAL_RELEASE_SIGNATURE_INVALID')
  const measured = await measure(root, identity.version)
  if (
    payload.inventorySha256 !== measured.inventorySha256 ||
    payload.files !== measured.files ||
    payload.bytes !== measured.bytes
  )
    return fail('COMMERCIAL_RELEASE_BYTES_MISMATCH')
  return { manifestSha256: sealSha256, files: measured.files, bytes: measured.bytes }
}

async function installerDigest(
  path: string,
  version: string
): Promise<Pick<Receipt, 'installerName' | 'installerSha256' | 'installerSize'>> {
  const installerName = 'canvas-studio-commercial-offline-' + version + '-setup.exe'
  if (basename(path) !== installerName) fail('COMMERCIAL_RELEASE_LAYOUT_INVALID')
  const { size, sha256 } = await readFileDigest(path, MAX_FILE)
  if (!size) fail('COMMERCIAL_RELEASE_FILE_INVALID')
  return { installerName, installerSha256: sha256, installerSize: size }
}

/** Only AFTER the internal seal and final installer signature, never embed this receipt back in the file. */
export async function prepareInstallerReceipt(
  root: string,
  installer: string,
  identity: CommercialArtifactIdentity
): Promise<Job> {
  const { fields } = trusted(identity)
  const { manifestSha256 } = await verifyInventory(root, identity)
  const measured = await installerDigest(installer, fields.version)
  return signingJob('commercialInstallerV1', {
    ...fields,
    kind: 'installer-v1',
    manifestSha256,
    ...measured
  })
}

/** Verify replacement bytes on an independently trusted machine; never execute or install them. */
export async function verifyRepairMedia(
  installer: string,
  receipt: string,
  identity: CommercialArtifactIdentity
): Promise<{
  manifestSha256: string
  installerSha256: string
}> {
  const { payload } = await readSeal(receipt, identity, 'commercialInstallerV1')
  if (payload.kind !== 'installer-v1') return fail('COMMERCIAL_RELEASE_SIGNATURE_INVALID')
  const measured = await installerDigest(installer, identity.version)
  if (
    payload.installerName !== measured.installerName ||
    payload.installerSize !== measured.installerSize ||
    payload.installerSha256 !== measured.installerSha256
  )
    return fail('COMMERCIAL_RELEASE_BYTES_MISMATCH')
  return { manifestSha256: payload.manifestSha256, installerSha256: measured.installerSha256 }
}

/** Compare the receipt with the signed inventory actually read from a clean installation. */
export async function verifyDelivery(
  root: string,
  installer: string,
  receipt: string,
  identity: CommercialArtifactIdentity
): Promise<{
  manifestSha256: string
  installerSha256: string
  files: number
  bytes: number
}> {
  const installed = await verifyInventory(root, identity)
  const replacement = await verifyRepairMedia(installer, receipt, identity)
  if (installed.manifestSha256 !== replacement.manifestSha256)
    fail('COMMERCIAL_RELEASE_BYTES_MISMATCH')
  return { ...installed, ...replacement }
}
