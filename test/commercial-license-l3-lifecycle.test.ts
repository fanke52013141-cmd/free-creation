import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  canonicalBytes,
  commercialRevocationPolicyV2SigningInput,
  generateIssuerKey,
  generateRootKey,
  issueIssuerCert,
  issueLicense,
  LICENSE_PRODUCT,
  sealCommercialRevocationPolicyV2,
  signWithPurpose,
  type CommercialRevocationPolicyV2Payload,
  type DeviceRequest,
  type TrustedRoot
} from '@free-creation/license-protocol'
import { LicenseService } from '../src/main/security/license/service'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'
import type { DeviceKeyAdapter } from '../src/main/security/license/device/adapter'

let temp: string
const now = 1_900_000_000
beforeEach(() => { temp = mkdtempSync(join(tmpdir(), 'fc-l3-commercial-synthetic-')) })
afterEach(() => { rmSync(temp, { force: true, recursive: true }) })

function fixture() {
  // Test-only disposable authority and software-backed device. Never enter production trust configuration.
  const rootKey = generateRootKey()
  const issuer = generateIssuerKey()
  const root: TrustedRoot = { kid: rootKey.kid, publicKey: rootKey.publicKey }
  const cert = issueIssuerCert({
    root: rootKey, issuer, subject: 'synthetic-l3-test', capabilities: ['license.issue'],
    notBefore: now - 1000, notAfter: now + 1000
  })
  const dev = createInMemorySoftwareAdapter()
  const adapter: DeviceKeyAdapter = {
    keySource: 'tpm-pcp',
    probe: () => dev.probe(), createDeviceKeys: () => dev.createDeviceKeys(),
    readPublicKeys: async () => ({ ...await dev.readPublicKeys(), keySource: 'tpm-pcp' }),
    attestChallenge: (input) => dev.attestChallenge(input),
    sign: (data) => dev.sign(data), unwrap: (data) => dev.unwrap(data),
    destroyDeviceKeys: async () => { throw new Error('not involved in the license lifecycle') }
  }
  const boot = () => new LicenseService({
    root, adapter, storageDir: temp, now: () => now, commercialRecipientOnly: true
  })
  function policy(
    stream: CommercialRevocationPolicyV2Payload['stream'], sequence: number, revokedIds: string[]
  ): string {
    const payload: CommercialRevocationPolicyV2Payload = {
      v: 2, channel: 'commercial-offline', product: LICENSE_PRODUCT,
      rootKid: root.kid, stream, sequence, revokedIds: [...revokedIds].sort(),
      policyId: randomUUID(), issuedAt: now + 300_000 // Diagnostic only, not a trusted time source.
    }
    expect(commercialRevocationPolicyV2SigningInput(payload).length).toBeGreaterThan(0)
    const signature = signWithPurpose({
      purpose: 'commercialRevocationV2', kid: root.kid,
      privateKeyPem: rootKey.privateKeyPem, payloadBytes: canonicalBytes(payload)
    })
    return sealCommercialRevocationPolicyV2(payload, signature, root).policyText
  }
  async function signedLicense(sequence: number) {
    await dev.createDeviceKeys()
    const device = await adapter.readPublicKeys()
    const request: DeviceRequest = {
      v: 1, product: LICENSE_PRODUCT, requestId: randomUUID(), createdAt: now, device
    }
    const signed = issueLicense({
      issuer, issuerCert: cert.payload, request, sequence, role: 'recipient', term: 'permanent', nowSec: now
    })
    return {
      id: signed.payload.licenseId,
      text: JSON.stringify({ issuerCert: cert.envelope, license: signed.envelope })
    }
  }
  return { boot, policy, signedLicense, certId: cert.payload.certId }
}

it('resumes signed cumulative independent streams without accepting older, incomplete or conflicting policies', async () => {
  const { boot, policy, certId } = fixture()
  const a = randomUUID()
  const b = randomUUID()
  const file = join(temp, 'commercial-license.json')
  const first = boot()
  const skippedTo = policy('license-revocations', 5, [a, b])
  expect(await first.importRevocationPolicy(skippedTo)).toEqual({ applied: true, sequence: 5 })
  const reopened = boot()
  const persisted = readFileSync(file)
  expect(await reopened.importRevocationPolicy(skippedTo)).toEqual({ applied: false, sequence: 5 })
  await expect(reopened.importRevocationPolicy(policy('license-revocations', 4, [a, b])))
    .rejects.toMatchObject({ code: 'COMMERCIAL_POLICY_STALE' })
  await expect(reopened.importRevocationPolicy(policy('license-revocations', 5, [a, b])))
    .rejects.toMatchObject({ code: 'COMMERCIAL_POLICY_CONFLICT' })
  await expect(reopened.importRevocationPolicy(policy('license-revocations', 6, [b])))
    .rejects.toMatchObject({ code: 'COMMERCIAL_POLICY_NOT_CUMULATIVE' })
  expect(readFileSync(file)).toEqual(persisted)
  expect(await reopened.importRevocationPolicy(policy('issuer-revocations', 1, [certId])))
    .toEqual({ applied: true, sequence: 1 })
  const state = JSON.parse(readFileSync(file, 'utf8')).state
  expect(state.revokedLicenseIds).toEqual([a, b].sort())
  expect(state.revokedIssuerCertIds).toEqual([certId])
})

it('does not replace a permanent receipt at equal sequence; accepted revocation locks the installed license', async () => {
  const { boot, policy, signedLicense } = fixture()
  const first = await signedLicense(1)
  const different = await signedLicense(1)
  const service = boot()
  const file = join(temp, 'commercial-license.json')
  expect(await service.importLicense(first.text)).toMatchObject({ state: 'active', expiresAt: null })
  const persisted = readFileSync(file)
  const sameSignedArtifact = JSON.stringify(JSON.parse(first.text), null, 2)
  expect(await service.importLicense(sameSignedArtifact)).toMatchObject({ licenseId: first.id })
  await expect(service.importLicense(different.text)).rejects.toMatchObject({ code: 'LICENSE_SEQUENCE_CONFLICT' })
  expect(readFileSync(file)).toEqual(persisted)
  expect(service.snapshot.licenseId).toBe(first.id)
  expect(await service.importRevocationPolicy(policy('license-revocations', 2, [first.id])))
    .toEqual({ applied: true, sequence: 2 })
  expect(service.snapshot).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
  expect(await boot().evaluateOnBoot()).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
})

it('keeps old deny entries and fail-closes if a stored v2 projection no longer matches its signature', async () => {
  const { boot, policy } = fixture()
  const a = randomUUID()
  const b = randomUUID()
  const file = join(temp, 'commercial-license.json')
  writeFileSync(file, JSON.stringify({
    version: 1, storedLicense: null, pending: null, state: {
      version: 1, maxSequenceSeen: 0, lastAcceptedUtcSec: null, appliedPolicySequence: 8,
      revokedLicenseIds: [a], revokedIssuerCertIds: [], updatedAtUtcSec: now
    }
  }))
  const old = readFileSync(file)
  const service = boot()
  await expect(service.importRevocationPolicy(policy('license-revocations', 1, [b])))
    .rejects.toMatchObject({ code: 'COMMERCIAL_POLICY_NOT_CUMULATIVE' })
  expect(readFileSync(file)).toEqual(old)
  expect(await service.importRevocationPolicy(policy('license-revocations', 2, [a, b])))
    .toEqual({ applied: true, sequence: 2 })
  const corrupt = JSON.parse(readFileSync(file, 'utf8'))
  corrupt.state.revokedLicenseIds = []
  writeFileSync(file, JSON.stringify(corrupt))
  expect(await boot().evaluateOnBoot()).toMatchObject({
    state: 'locked', reasonCode: 'LICENSE_COMMERCIAL_STORAGE_INVALID'
  })
})
