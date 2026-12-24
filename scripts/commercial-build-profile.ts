import { createPublicKey } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { parseStrictJson } from '../packages/license-protocol/src/canonical.ts'
import { kidFromSpki } from '../packages/license-protocol/src/sign.ts'
import { TRUSTED_ROOT } from '../src/main/security/license/trusted-root.generated.ts'
import { COMMERCIAL_OFFLINE_RELEASE } from '../build/commercial-offline-release.ts'

export type CommercialBuildErrorCode =
  | 'COMMERCIAL_BUILD_PROFILE_UNKNOWN'
  | 'COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH'
  | 'COMMERCIAL_BUILD_PROFILE_CONFLICT'
  | 'COMMERCIAL_BUILD_ROOT_REQUIRED'
  | 'COMMERCIAL_BUILD_ROOT_UNREADABLE'
  | 'COMMERCIAL_BUILD_ROOT_INVALID'
  | 'COMMERCIAL_BUILD_ROOT_DEVELOPMENT'
  | 'COMMERCIAL_BUILD_ROOT_NOT_APPROVED'
  | 'COMMERCIAL_BUILD_ROOT_FINGERPRINT_MISMATCH'

/** Public diagnostics must never echo input paths, file text, or credentials. */
export class CommercialBuildError extends Error {
  constructor(readonly code: CommercialBuildErrorCode) {
    super(code)
  }
}

function fail(code: CommercialBuildErrorCode): never {
  throw new CommercialBuildError(code)
}

const PROFILE = COMMERCIAL_OFFLINE_RELEASE.profile
const ROOT_FILE = 'CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE'
const MAX_ROOT_FILE_BYTES = 4096
const KID = /^sha256-[a-f0-9]{64}$/
const ED25519_SPKI = /^[A-Za-z0-9_-]{59}$/
const CONFLICTING_BUILD_INPUTS = [
  'CANVAS_OWNER',
  'CANVAS_DISTRIBUTION',
  'CANVAS_LICENSE_DEV_BYPASS',
  'CANVAS_LICENSE_TRUSTED_ROOT_STORE',
  'CANVAS_LICENSE_ALLOW_SOFTWARE_DEVICE',
  'CANVAS_DATA_DIR',
  'ELECTRON_RENDERER_URL',
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'NODE_PATH'
] as const

export type CommercialTrustRoot = Readonly<{ kid: string; publicKey: string }>
export type BuildProfile =
  | Readonly<{ lite?: 'lite-image' | 'lite-media'; commercial: false; owner: boolean; distribution: boolean; trustedRoot: null }>
  | Readonly<{
      lite?: never
      commercial: true
      owner: false
      distribution: false
      trustedRoot: CommercialTrustRoot
    }>

type BuildSelection = Readonly<{
  command: 'serve' | 'build'
  mode: string
  /** Passed by the build code from a reviewed configuration, never an environment override. */
  approvedRootKid: string | null
}>

function readBoundedPublicRoot(path: string): string {
  let fd: number
  try {
    if (!lstatSync(path).isFile()) return fail('COMMERCIAL_BUILD_ROOT_INVALID')
    // Avoid a named pipe blocking a build (including a race after lstat on Unix).
    const flags =
      constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW)
    fd = openSync(path, flags)
  } catch (error) {
    if (error instanceof CommercialBuildError) throw error
    return fail('COMMERCIAL_BUILD_ROOT_UNREADABLE')
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size < 1 || info.size > MAX_ROOT_FILE_BYTES) {
      return fail('COMMERCIAL_BUILD_ROOT_INVALID')
    }
    const buffer = Buffer.alloc(MAX_ROOT_FILE_BYTES + 1)
    let offset = 0
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null)
      if (count === 0) break
      offset += count
    }
    if (offset < 1 || offset > MAX_ROOT_FILE_BYTES) return fail('COMMERCIAL_BUILD_ROOT_INVALID')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      buffer.subarray(0, offset)
    )
  } catch {
    return fail('COMMERCIAL_BUILD_ROOT_INVALID')
  } finally {
    closeSync(fd)
  }
}

function parsePublicRoot(text: string): CommercialTrustRoot {
  let value: unknown
  try {
    // The protocol parser rejects duplicates. Use native JSON.parse for the shape check
    // so even a special key like "__proto__" remains visible as an own property.
    parseStrictJson(text)
    value = JSON.parse(text) as unknown
  } catch {
    return fail('COMMERCIAL_BUILD_ROOT_INVALID')
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail('COMMERCIAL_BUILD_ROOT_INVALID')
  }
  const fields = value as Record<string, unknown>
  if (fields.environment === 'development') return fail('COMMERCIAL_BUILD_ROOT_DEVELOPMENT')
  if (
    Object.keys(fields).sort().join(',') !== 'environment,kid,publicKey,version' ||
    fields.version !== 1 ||
    fields.environment !== 'production' ||
    typeof fields.kid !== 'string' ||
    !KID.test(fields.kid) ||
    typeof fields.publicKey !== 'string' ||
    !ED25519_SPKI.test(fields.publicKey)
  ) {
    return fail('COMMERCIAL_BUILD_ROOT_INVALID')
  }
  const { kid, publicKey } = fields
  const der = Buffer.from(publicKey, 'base64url')
  const computedKid = kidFromSpki(der)
  if (kid === TRUSTED_ROOT.kid || computedKid === TRUSTED_ROOT.kid) {
    return fail('COMMERCIAL_BUILD_ROOT_DEVELOPMENT')
  }
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (
      der.toString('base64url') !== publicKey ||
      key.asymmetricKeyType !== 'ed25519' ||
      !key.export({ format: 'der', type: 'spki' }).equals(der)
    ) {
      return fail('COMMERCIAL_BUILD_ROOT_INVALID')
    }
  } catch {
    return fail('COMMERCIAL_BUILD_ROOT_INVALID')
  }
  if (kid !== computedKid) return fail('COMMERCIAL_BUILD_ROOT_FINGERPRINT_MISMATCH')
  return { kid, publicKey }
}

export function resolveBuildProfile(
  env: NodeJS.ProcessEnv,
  selection: BuildSelection
): BuildProfile {
  const requested = env.CANVAS_BUILD_PROFILE
  const isCommercial = requested === PROFILE
  const rootPath = env[ROOT_FILE]

  const liteMode = (s: string | undefined): s is 'lite-image' | 'lite-media' =>
    s === 'lite-image' || s === 'lite-media'
  if (liteMode(requested) || liteMode(selection.mode)) {
    if (!liteMode(requested) || selection.mode !== requested || selection.command !== 'build') {
      return fail('COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH')
    }
    if (rootPath || CONFLICTING_BUILD_INPUTS.some(key => Boolean(env[key])) ||
        (env.NODE_ENV !== undefined && env.NODE_ENV !== 'production') ||
        Object.keys(env).some(key => /^(?:CANVAS_QA_|CS_LICENSE_QA_)/i.test(key) && Boolean(env[key]))) {
      return fail('COMMERCIAL_BUILD_PROFILE_CONFLICT')
    }
    return { lite: requested, commercial: false, owner: false, distribution: false, trustedRoot: null }
  }
  if (requested && !isCommercial) return fail('COMMERCIAL_BUILD_PROFILE_UNKNOWN')
  if (
    isCommercial !== (selection.mode === PROFILE) ||
    (isCommercial && selection.command !== 'build')
  ) {
    return fail('COMMERCIAL_BUILD_PROFILE_MODE_MISMATCH')
  }

  if (!isCommercial) {
    if (rootPath) return fail('COMMERCIAL_BUILD_PROFILE_CONFLICT')
    return {
      commercial: false,
      owner: env.CANVAS_OWNER === '1',
      distribution: env.CANVAS_DISTRIBUTION === '1',
      trustedRoot: null
    }
  }
  if (
    CONFLICTING_BUILD_INPUTS.some((key) => Boolean(env[key])) ||
    (env.NODE_ENV !== undefined && env.NODE_ENV !== 'production') ||
    Object.keys(env).some((key) => /^(?:CANVAS_QA_|CS_LICENSE_QA_)/i.test(key) && Boolean(env[key]))
  ) {
    return fail('COMMERCIAL_BUILD_PROFILE_CONFLICT')
  }
  if (!rootPath?.trim()) return fail('COMMERCIAL_BUILD_ROOT_REQUIRED')
  const approved = selection.approvedRootKid
  // A channel that is not enrolled must not read any purported key file.
  if (!approved || !KID.test(approved)) return fail('COMMERCIAL_BUILD_ROOT_NOT_APPROVED')
  if (approved === TRUSTED_ROOT.kid) return fail('COMMERCIAL_BUILD_ROOT_DEVELOPMENT')
  const trustedRoot = parsePublicRoot(readBoundedPublicRoot(rootPath))
  if (trustedRoot.kid !== approved) return fail('COMMERCIAL_BUILD_ROOT_FINGERPRINT_MISMATCH')
  return { commercial: true, owner: false, distribution: false, trustedRoot }
}
