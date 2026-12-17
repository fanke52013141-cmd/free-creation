/**
 * Independent root-only cumulative revocation policy for the commercial offline channel.
 * Legacy v1 policy formats and the customer .cslicense format are unchanged.
 */
import { Buffer } from 'node:buffer'
import { createHash, createPublicKey } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes, decodeBase64Url, parseStrictJson, signingInput } from './canonical.ts'
import { LicenseProtocolError } from './errors.ts'
import { kidFromSpki, verifyWithPurpose } from './sign.ts'
import {
  EnvelopeSchema,
  FILE_SIZE_LIMITS,
  KidSchema,
  LICENSE_PRODUCT,
  UtcSecondsSchema,
  UuidSchema,
  type Envelope,
  type TrustedRoot
} from './types.ts'

export const COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL = 'commercial-offline'
export const CommercialRevocationStreamV2Schema = z.enum([
  'license-revocations',
  'issuer-revocations'
])
export type CommercialRevocationStreamV2 = z.infer<typeof CommercialRevocationStreamV2Schema>

const Limits = { 'license-revocations': 10_000, 'issuer-revocations': 1_000 } as const
const UuidLower = UuidSchema.refine((id) => id === id.toLowerCase())
const Digest = /^[0-9a-f]{64}$/

export const CommercialRevocationPolicyV2PayloadSchema = z
  .strictObject({
    v: z.literal(2),
    product: z.literal(LICENSE_PRODUCT),
    channel: z.literal(COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL),
    rootKid: KidSchema,
    stream: CommercialRevocationStreamV2Schema,
    sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    policyId: UuidLower,
    /** Seller diagnosis only. Acceptance order does not rely on client wall time. */
    issuedAt: UtcSecondsSchema,
    revokedIds: z.array(UuidLower).max(Limits['license-revocations'])
  })
  .superRefine((payload, ctx) => {
    if (payload.revokedIds.length > Limits[payload.stream]) {
      ctx.addIssue({ code: 'custom', path: ['revokedIds'], message: '撤销列表超限' })
    }
    for (let index = 1; index < payload.revokedIds.length; index += 1) {
      if (payload.revokedIds[index - 1] >= payload.revokedIds[index]) {
        ctx.addIssue({
          code: 'custom',
          path: ['revokedIds'],
          message: '撤销列表必须已排序且无重复'
        })
        break
      }
    }
  })

export type CommercialRevocationPolicyV2Payload = z.infer<
  typeof CommercialRevocationPolicyV2PayloadSchema
>

const PolicyFile = z.strictObject({ policy: EnvelopeSchema })

export interface VerifiedCommercialRevocationPolicyV2 {
  payload: CommercialRevocationPolicyV2Payload
  /** SHA-256 of the canonical signed body, independent of file presentation. */
  policySha256: string
  /** Canonical policy file text. */
  policyText: string
  envelope: Envelope
}

function badPolicy(): never {
  throw new LicenseProtocolError('SCHEMA_INVALID', '商业撤销策略结构非法')
}

export function assertCommercialRevocationPolicyRoot(root: TrustedRoot): void {
  try {
    const result = KidSchema.safeParse(root.kid)
    if (!result.success || root.publicKey.length !== 59) throw new Error('root format')
    const bytes = decodeBase64Url(root.publicKey)
    const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      !key.export({ format: 'der', type: 'spki' }).equals(bytes) ||
      kidFromSpki(bytes) !== root.kid
    )
      throw new Error('root identity')
  } catch {
    throw new LicenseProtocolError('KID_MISMATCH', '商业撤销受信根无效')
  }
}

function checkBody(raw: unknown): CommercialRevocationPolicyV2Payload {
  const parsed = CommercialRevocationPolicyV2PayloadSchema.safeParse(raw)
  if (!parsed.success) return badPolicy()
  return parsed.data
}

function checkAuthority(root: TrustedRoot, rootKid: string): void {
  assertCommercialRevocationPolicyRoot(root)
  if (root.kid !== rootKid) throw new LicenseProtocolError('KID_MISMATCH', '商业撤销不属于该受信根')
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function signatureBytes(value: string): Buffer {
  try {
    if (value.length !== 86) throw new Error('signature length')
    const bytes = decodeBase64Url(value)
    if (bytes.length !== 64) throw new Error('signature length')
    return bytes
  } catch {
    throw new LicenseProtocolError('SIGNATURE_INVALID', '商业撤销签名格式非法')
  }
}

/** Bytes for an independent offline root signer. No key creation or signing here. */
export function commercialRevocationPolicyV2SigningInput(
  payload: CommercialRevocationPolicyV2Payload
): Buffer {
  const checked = checkBody(payload)
  return signingInput('commercialRevocationV2', checked.rootKid, canonicalBytes(checked))
}

function verifyCanonicalEnvelope(
  envelope: Envelope,
  body: CommercialRevocationPolicyV2Payload,
  bytes: Buffer,
  root: TrustedRoot
): VerifiedCommercialRevocationPolicyV2 {
  checkAuthority(root, body.rootKid)
  if (envelope.kid !== body.rootKid)
    throw new LicenseProtocolError('KID_MISMATCH', '商业撤销根指纹不一致')
  signatureBytes(envelope.sig)
  if (
    !verifyWithPurpose({
      purpose: 'commercialRevocationV2',
      kid: envelope.kid,
      publicKey: root.publicKey,
      payloadBytes: bytes,
      sig: envelope.sig
    })
  ) {
    throw new LicenseProtocolError('SIGNATURE_INVALID', '商业撤销签名验证失败')
  }
  return {
    payload: body,
    policySha256: digest(bytes),
    policyText: canonicalBytes({ policy: envelope }).toString('utf8'),
    envelope
  }
}

export function sealCommercialRevocationPolicyV2(
  payload: CommercialRevocationPolicyV2Payload,
  sig: string,
  trustedRoot: TrustedRoot
): VerifiedCommercialRevocationPolicyV2 {
  const body = checkBody(payload)
  const bytes = canonicalBytes(body)
  return verifyCanonicalEnvelope(
    { kid: body.rootKid, payload: bytes.toString('base64url'), sig },
    body,
    bytes,
    trustedRoot
  )
}

export function verifyCommercialRevocationPolicyV2(
  text: string,
  trustedRoot: TrustedRoot
): VerifiedCommercialRevocationPolicyV2 {
  if (Buffer.byteLength(text, 'utf8') > FILE_SIZE_LIMITS.policy) {
    throw new LicenseProtocolError('FILE_TOO_LARGE', '商业撤销策略文件超限')
  }
  parseStrictJson(text)
  const parsed = PolicyFile.safeParse(JSON.parse(text) as unknown)
  if (!parsed.success) return badPolicy()
  const envelope = parsed.data.policy
  checkAuthority(trustedRoot, envelope.kid)
  const bytes = decodeBase64Url(envelope.payload)
  let raw: unknown
  try {
    const json = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
    parseStrictJson(json)
    raw = JSON.parse(json) as unknown
  } catch {
    return badPolicy()
  }
  const body = checkBody(raw)
  if (!canonicalBytes(body).equals(bytes)) return badPolicy()
  return verifyCanonicalEnvelope(envelope, body, bytes, trustedRoot)
}

export interface CommercialRevocationV2HighWater {
  stream: CommercialRevocationStreamV2
  sequence: number
  policySha256: string
  revokedIds: readonly string[]
}

export type CommercialRevocationV2Advance =
  'apply' | 'replay' | 'stale' | 'conflict' | 'not-cumulative'

/** Compare an independently verified incoming policy with the same persisted stream. */
export function compareCommercialRevocationPolicyV2(
  previous: CommercialRevocationV2HighWater | undefined,
  next: VerifiedCommercialRevocationPolicyV2
): CommercialRevocationV2Advance {
  if (!previous) return 'apply'
  if (
    previous.stream !== next.payload.stream ||
    !Number.isSafeInteger(previous.sequence) ||
    previous.sequence < 1 ||
    !Digest.test(previous.policySha256) ||
    !Array.isArray(previous.revokedIds) ||
    previous.revokedIds.length > Limits[next.payload.stream] ||
    previous.revokedIds.some(
      (id, index) =>
        !UuidLower.safeParse(id).success || (index > 0 && previous.revokedIds[index - 1] >= id)
    )
  )
    return 'conflict'
  if (next.payload.sequence < previous.sequence) return 'stale'
  if (next.payload.sequence === previous.sequence) {
    return next.policySha256 === previous.policySha256 &&
      previous.revokedIds.length === next.payload.revokedIds.length &&
      previous.revokedIds.every((id, index) => id === next.payload.revokedIds[index])
      ? 'replay'
      : 'conflict'
  }
  const ids = new Set(next.payload.revokedIds)
  return previous.revokedIds.every((id) => ids.has(id)) ? 'apply' : 'not-cumulative'
}
