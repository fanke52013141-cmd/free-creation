/** Temporary, in-memory keys for tests only. No production issuance, Windows or TPM claim. */
import { randomUUID } from 'node:crypto'
import {
  canonicalBytes,
  generateIssuerKey,
  generateRootKey,
  issueIssuerCert,
  issueLicense,
  LICENSE_PRODUCT,
  sealCommercialRevocationPolicyV2,
  signWithPurpose,
  type CommercialRevocationPolicyV2Payload,
  type DeviceRequest
} from '@free-creation/license-protocol'
import { LicenseService } from '../../../src/main/security/license/service'
import { createInMemorySoftwareAdapter } from '../../../src/main/security/license/device/software'
import type { DeviceKeyAdapter } from '../../../src/main/security/license/device/adapter'

export function receipts(directory: string) {
  const rootKey = generateRootKey()
  const issuer = generateIssuerKey()
  const root = { kid: rootKey.kid, publicKey: rootKey.publicKey }
  const now = Math.floor(Date.now() / 1000)
  const cert = issueIssuerCert({
    root: rootKey,
    issuer,
    subject: 'synthetic-l3c-only',
    capabilities: ['license.issue'],
    notBefore: now - 300,
    notAfter: now + 500_000
  })
  const software = createInMemorySoftwareAdapter()
  const adapter: DeviceKeyAdapter = {
    keySource: 'tpm-pcp',
    probe: () => software.probe(),
    createDeviceKeys: () => software.createDeviceKeys(),
    readPublicKeys: async () => ({ ...(await software.readPublicKeys()), keySource: 'tpm-pcp' }),
    attestChallenge: (request) => software.attestChallenge(request),
    sign: (input) => software.sign(input),
    unwrap: (input) => software.unwrap(input),
    destroyDeviceKeys: async () => {
      throw new Error('No key destruction')
    }
  }
  let clock = now
  const boot = () =>
    new LicenseService({
      root,
      adapter,
      storageDir: directory,
      now: () => clock,
      commercialRecipientOnly: true
    })
  const issue = async (sequence: number, short = false) => {
    await adapter.createDeviceKeys()
    const request: DeviceRequest = {
      v: 1,
      product: LICENSE_PRODUCT,
      requestId: randomUUID(),
      createdAt: now,
      device: await adapter.readPublicKeys()
    }
    const signed = issueLicense({
      issuer,
      issuerCert: cert.payload,
      request,
      sequence,
      role: 'recipient',
      ...(short ? { term: 'days' as const, days: 1 } : { term: 'permanent' as const }),
      nowSec: now
    })
    return {
      id: signed.payload.licenseId,
      expiresAt: signed.payload.expiresAt,
      text: JSON.stringify({ issuerCert: cert.envelope, license: signed.envelope })
    }
  }
  const policy = (
    ids: string[],
    sequence = 1,
    stream: CommercialRevocationPolicyV2Payload['stream'] = 'license-revocations'
  ) => {
    const payload: CommercialRevocationPolicyV2Payload = {
      v: 2,
      product: LICENSE_PRODUCT,
      channel: 'commercial-offline',
      rootKid: root.kid,
      stream,
      sequence,
      policyId: randomUUID(),
      issuedAt: now,
      revokedIds: [...ids].sort()
    }
    const signature = signWithPurpose({
      purpose: 'commercialRevocationV2',
      kid: root.kid,
      privateKeyPem: rootKey.privateKeyPem,
      payloadBytes: canonicalBytes(payload)
    })
    return sealCommercialRevocationPolicyV2(payload, signature, root).policyText
  }
  return {
    adapter,
    boot,
    issue,
    policy,
    certId: cert.payload.certId,
    setClock: (value: number) => {
      clock = value
    }
  }
}
