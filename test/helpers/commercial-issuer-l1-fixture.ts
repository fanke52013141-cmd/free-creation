import { constants, createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  canonicalBytes, deviceRequestV2SigningInput, deviceSummaryFromSpki, kidFromSpki, LICENSE_PRODUCT,
  sealDeviceRequestV2, signingInput, type DeviceRequest, type DeviceRequestV2, type DeviceRequestV2Payload,
  type Envelope, type IssuerCertCapability, type JsonValue, type TrustedRoot
} from '../../packages/license-protocol/src/index.ts'

export const fixtureNow = 1_800_000_000
export const fixtureActor = { actorRef: 'qa-operator', nowSec: fixtureNow } as const
export const fixtureSeat = { orderRef: 'qa-order-one', seatRef: 'seat-01' } as const

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}
function syntheticRsaSpki(label: string): Buffer {
  // A deterministic public-only wrapping-key fixture, not proof of wrap-key possession.
  const n = Buffer.concat(Array.from({ length: 8 }, (_unused, index) => digest(`local-issuer-QA/${label}/${index}`)))
  n[0] |= 0x80
  n[n.length - 1] |= 1
  return createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: n.toString('base64url'), e: 'AQAB' } })
    .export({ type: 'spki', format: 'der' })
}
const softwareSigners = new Map<number, { privateKey: KeyObject; publicKey: KeyObject }>()
function syntheticRequestKeys(variant: number): { signSpki: Buffer; wrapSpki: Buffer; privateKey: KeyObject } {
  let signer = softwareSigners.get(variant)
  if (!signer) {
    signer = generateKeyPairSync('rsa', { modulusLength: 2048 })
    softwareSigners.set(variant, signer)
  }
  return {
    signSpki: signer.publicKey.export({ format: 'der', type: 'spki' }),
    wrapSpki: syntheticRsaSpki(`wrap-${variant}`), privateKey: signer.privateKey
  }
}
function syntheticRequestId(variant: number): string {
  return '11111111-1111-4111-a111-' + variant.toString().padStart(12, '0')
}
function syntheticRequestDevice(variant: number): DeviceRequestV2Payload['device'] {
  const { signSpki, wrapSpki } = syntheticRequestKeys(variant)
  return {
    signPublicKey: signSpki.toString('base64url'), wrapPublicKey: wrapSpki.toString('base64url'),
    deviceSummary: deviceSummaryFromSpki(signSpki, wrapSpki)
  }
}
export function syntheticLegacyRequest(variant = 1): DeviceRequest {
  return {
    v: 1, product: LICENSE_PRODUCT, requestId: syntheticRequestId(variant), createdAt: fixtureNow,
    device: { ...syntheticRequestDevice(variant), ekPublicKeyHash: null, keySource: 'tpm-pcp' }
  }
}
export function syntheticRequest(
  variant = 1,
  overrides: Partial<Pick<DeviceRequestV2Payload, 'createdAt' | 'requestId' | 'nonce'>> = {},
  differentPurpose = false
): DeviceRequestV2 {
  const body: DeviceRequestV2Payload = {
    v: 2, product: LICENSE_PRODUCT, requestId: syntheticRequestId(variant), createdAt: fixtureNow,
    nonce: digest(`disposable-qa-nonce-${variant}`).toString('base64url'),
    device: syntheticRequestDevice(variant), ...overrides
  }
  const message = differentPurpose
    ? Buffer.concat([Buffer.from('QA/unrelated-purpose\0'), canonicalBytes(body)])
    : deviceRequestV2SigningInput(body)
  const signature = sign('sha256', message, {
    key: syntheticRequestKeys(variant).privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32
  }).toString('base64url')
  return differentPurpose
    ? { ...body, proof: { algorithm: 'rsa-pss-sha256-salt32', signature } }
    : sealDeviceRequestV2(body, signature).request
}

/** Disposable in-memory synthetic signers only; no production authority or private input/export. */
function fixtureSigner(): { root: TrustedRoot; signMessage(message: Uint8Array): string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  return {
    root: { kid: kidFromSpki(der), publicKey: der.toString('base64url') },
    signMessage: (message) => sign(null, message, privateKey).toString('base64url')
  }
}
export function fixtureAuthority(): {
  root: TrustedRoot
  certText(options?: { capabilities?: IssuerCertCapability[]; expiresAt?: number }): string
  signIntent(signingMessage: string): string
  wrongSigner(signingMessage: string): string
} {
  const trusted = fixtureSigner()
  const issuer = fixtureSigner()
  const independent = fixtureSigner()
  return {
    root: trusted.root,
    certText(options = {}) {
      const body = canonicalBytes({
        v: 1, certId: '22222222-2222-4222-a222-222222222222', subject: 'SYNTHETIC COMMERCIAL ISSUER QA',
        purpose: 'license-issue', capabilities: options.capabilities ?? ['license.issue'], publicKey: issuer.root.publicKey,
        notBefore: fixtureNow - 120, notAfter: options.expiresAt ?? fixtureNow + 3_600
      } satisfies JsonValue)
      const certificate: Envelope = {
        kid: trusted.root.kid, payload: body.toString('base64url'),
        sig: trusted.signMessage(signingInput('issuerCert', trusted.root.kid, body))
      }
      return JSON.stringify(certificate)
    },
    signIntent(message) { return issuer.signMessage(Buffer.from(message, 'base64url')) },
    wrongSigner(message) { return independent.signMessage(Buffer.from(message, 'base64url')) }
  }
}
