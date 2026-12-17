/**
 * Optional signed device request. This is not an attestation protocol.
 * A valid proof binds the request to possession of K_sign when signed; it says
 * nothing about TPM provenance, verifier freshness, or control of K_wrap.
 */
import { Buffer } from 'node:buffer'
import { createHash, createPublicKey } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes, decodeBase64Url, parseStrictJson } from './canonical.ts'
import { LicenseProtocolError } from './errors.ts'
import { deviceSummaryFromSpki } from './proof.ts'
import { RSA_MODULUS_BITS, rsaPssSha256Salt32Verify } from './rsa.ts'
import { kidFromSpki } from './sign.ts'
import {
  Base64UrlSchema,
  Hex16Schema,
  LICENSE_PRODUCT,
  UtcSecondsSchema,
  UuidSchema
} from './types.ts'

export const DEVICE_REQUEST_V2_MAX_BYTES = 16 * 1024
export const DEVICE_REQUEST_V2_ASSURANCE = 'signing-key-possession'
export const DEVICE_REQUEST_V2_PURPOSE = 'CS/device-request/v2'
const algorithm = 'rsa-pss-sha256-salt32'

const DeviceV2Schema = z.strictObject({
  signPublicKey: Base64UrlSchema.max(512),
  wrapPublicKey: Base64UrlSchema.max(512),
  deviceSummary: Hex16Schema
})

export const DeviceRequestV2PayloadSchema = z.strictObject({
  v: z.literal(2),
  product: z.literal(LICENSE_PRODUCT),
  requestId: UuidSchema,
  createdAt: UtcSecondsSchema,
  /** Client-generated: diversification and replay bookkeeping, not a seller challenge. */
  nonce: Base64UrlSchema.length(43),
  device: DeviceV2Schema
})
export type DeviceRequestV2Payload = z.infer<typeof DeviceRequestV2PayloadSchema>

export const DeviceRequestV2Schema = z.strictObject({
  ...DeviceRequestV2PayloadSchema.shape,
  proof: z.strictObject({
    algorithm: z.literal(algorithm),
    /** One 2048-bit RSA signature with unpadded canonical base64url. */
    signature: Base64UrlSchema.length(342)
  })
})
export type DeviceRequestV2 = z.infer<typeof DeviceRequestV2Schema>

export interface VerifiedDeviceRequestV2 {
  request: DeviceRequestV2
  /** Canonical exact request file text, including the proof. */
  requestText: string
  /** Exact canonical request-file digest. PSS randomness changes this digest. */
  requestSha256: string
  /** Stable canonical signed-body digest, for same-body retries with independently produced PSS. */
  payloadSha256: string
  signKeyId: string
  wrapKeyId: string
  assurance: typeof DEVICE_REQUEST_V2_ASSURANCE
}

function invalidPayload(): never {
  throw new LicenseProtocolError('SCHEMA_INVALID', '设备申请字段非法')
}

function invalidProof(): never {
  throw new LicenseProtocolError('PROOF_INVALID', '设备申请签名无效')
}

function validatedPublicKey(value: string): Buffer {
  try {
    const der = decodeBase64Url(value)
    const key = createPublicKey({ key: der, type: 'spki', format: 'der' })
    if (
      key.asymmetricKeyType !== 'rsa' ||
      key.asymmetricKeyDetails?.modulusLength !== RSA_MODULUS_BITS ||
      !key.export({ type: 'spki', format: 'der' }).equals(der)
    ) {
      return invalidPayload()
    }
    return der
  } catch {
    return invalidPayload()
  }
}

function validateBody(value: unknown): {
  body: DeviceRequestV2Payload
  bytes: Buffer
  signKeyId: string
  wrapKeyId: string
} {
  const result = DeviceRequestV2PayloadSchema.safeParse(value)
  if (!result.success) return invalidPayload()
  const body = result.data
  if (decodeBase64Url(body.nonce).byteLength !== 32) return invalidPayload()
  const sign = validatedPublicKey(body.device.signPublicKey)
  const wrap = validatedPublicKey(body.device.wrapPublicKey)
  if (sign.equals(wrap) || body.device.deviceSummary !== deviceSummaryFromSpki(sign, wrap)) {
    return invalidPayload()
  }
  return {
    body,
    bytes: canonicalBytes(body),
    signKeyId: kidFromSpki(sign),
    wrapKeyId: kidFromSpki(wrap)
  }
}

function withPurpose(body: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(DEVICE_REQUEST_V2_PURPOSE, 'ascii'), Buffer.from([0]), body])
}

/** Sign these bytes with the existing device RSA K_sign, not an issuer key or a hash of these bytes. */
export function deviceRequestV2SigningInput(body: DeviceRequestV2Payload): Buffer {
  return withPurpose(validateBody(body).bytes)
}

function verifyEnvelope(request: DeviceRequestV2): VerifiedDeviceRequestV2 {
  const { proof, ...body } = request
  const checked = validateBody(body)
  if (
    !rsaPssSha256Salt32Verify({
      signPublicKey: checked.body.device.signPublicKey,
      message: withPurpose(checked.bytes),
      sig: proof.signature
    })
  ) {
    return invalidProof()
  }
  const requestBytes = canonicalBytes(request)
  return {
    request,
    requestText: requestBytes.toString('utf8'),
    requestSha256: createHash('sha256').update(requestBytes).digest('hex'),
    payloadSha256: createHash('sha256').update(checked.bytes).digest('hex'),
    signKeyId: checked.signKeyId,
    wrapKeyId: checked.wrapKeyId,
    assurance: DEVICE_REQUEST_V2_ASSURANCE
  }
}

/** Device-side: locally verify the received signer output before exposing the request file. */
export function sealDeviceRequestV2(
  body: DeviceRequestV2Payload,
  signature: string
): VerifiedDeviceRequestV2 {
  const result = DeviceRequestV2Schema.safeParse({ ...body, proof: { algorithm, signature } })
  if (!result.success) return invalidPayload()
  return verifyEnvelope(result.data)
}

/** Seller-side: a v1 file is never silently interpreted as a proof. */
export function verifyDeviceRequestV2(text: string): VerifiedDeviceRequestV2 {
  if (Buffer.byteLength(text, 'utf8') > DEVICE_REQUEST_V2_MAX_BYTES) {
    throw new LicenseProtocolError('FILE_TOO_LARGE', '设备申请文件超限')
  }
  // Strict parsing rejects duplicate keys. Native parsing then preserves an own
  // __proto__ field so strictObject rejects it like any other unknown field.
  parseStrictJson(text)
  const value = JSON.parse(text) as unknown
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidPayload()
  const version = (value as { v?: unknown }).v
  if (typeof version !== 'number' || !Number.isInteger(version)) return invalidPayload()
  if (version !== 2)
    throw new LicenseProtocolError('VERSION_UNSUPPORTED', '需要带签名的 v2 设备申请')
  const result = DeviceRequestV2Schema.safeParse(value)
  if (!result.success) return invalidPayload()
  return verifyEnvelope(result.data)
}
